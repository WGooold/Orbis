package com.orbising.orbis

import android.app.Application
import android.net.Uri
import android.os.Build
import android.provider.DocumentsContract
import android.util.Log
import android.os.SystemClock
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.add
import kotlinx.serialization.json.put
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.JsonObjectBuilder
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 握手看门狗写的告警（见 [HostConnection.connect] 里那个 8s 看门狗）。
 *
 * 抽成常量是为了**能在握手成功时把它撤掉**：`error` 是一条会弹出模态框的通道，而这条文案
 * 描述的处境（没有加密通道）可能下一秒就不成立了。撤不掉的话，用户会一直盯着一个已经过期的
 * 错误，唯一的出路是手动点「确定」。
 */
internal const val HANDSHAKE_STALLED_ERROR_SOURCE = "电脑端 Orbis 未打开，打开后会自动连接"
internal val HANDSHAKE_STALLED_ERROR get() = L10n.tr(HANDSHAKE_STALLED_ERROR_SOURCE)

/** pull 下载调度器的 tick 间隔：既要及时补超时的洞，又不要空转太频繁。 */
internal const val PULL_TICK_MS = 200L
/** 背压撤掉需求后的复活间隔（见 `runSessionSyncScheduler`）。 */
internal const val SYNC_BUSY_REVIVE_MS = 5_000L
/** 入站丢帧后补一次源端同步的最小间隔（ADR-0040 §4）：丢帧风暴不能变成重同步风暴。 */
internal const val INBOUND_RECOVERY_INTERVAL_MS = 3_000L

/**
 * 上传任务处于 uploading 却迟迟等不到 Host 的 read 时，重新 advertise（重发 init）的阈值。
 *
 * Host 是拉取方：只要它认得这个 uploadId，read 每 200ms 就该来一个。10s 没有动静，
 * 只可能是 Host 重启/空闲回收把句柄收走了——用任务自带的内容身份重新 advertise 一次，
 * Host 命中同一份 `.part` 回 ready 带续传偏移，传输原地接上。
 */
internal const val UPLOAD_READ_IDLE_MS = 10_000L

/**
 * Shared, app-wide stores. One instance each: every store persists the whole document, so two
 * independent copies racing across Host connections would lose each other's writes.
 */
internal class HostStores(private val application: Application) {
    // Set once by the hub before installing connections. Lazy initialization runs in their IO
    // startup worker, including migration, so the UI cannot wait on a disk-owning store lock.
    var legacyHostId: String? = null
    val sessionGraph = SessionGraphStore(application)
    val draft = DraftStore(application)
    val downloads by lazy { ArtifactDownloadStore(application).also { store -> legacyHostId?.let(store::adoptHostId) } }
    val uploads by lazy { ArtifactUploadStore(application).also { store -> legacyHostId?.let(store::adoptHostId) } }
    val lastSession = LastSessionStore(application)
    val downloadBrowserPaths by lazy { DownloadBrowserPathStore(application) }
    val notifier = InteractionNotifier(application).also { OrbisAppModeState.ensureLoaded(application) }
    private val launchJournals = mutableMapOf<String, ConfiguredLaunchJournal>()
    private val launchPreferencesLock = Any() // IO workers only

    // Re-pairing replaces HostConnection while a previous disk write may still be running.
    // Keep one ordered journal per Host for the hub's lifetime, as with the other shared stores.
    fun configuredLaunchJournal(hostId: String, scope: CoroutineScope): ConfiguredLaunchJournal = synchronized(launchJournals) {
        launchJournals.getOrPut(hostId) {
            val preferences by lazy { application.getSharedPreferences("orbis_configured_launch", android.content.Context.MODE_PRIVATE) }
            val key = "v2:$hostId"
            ConfiguredLaunchJournal(scope, read = {
                synchronized(launchPreferencesLock) { preferences.getString(key, null) ?: preferences.getString(hostId, null) }?.let { raw ->
                    runCatching { E2eJson.json.parseToJsonElement(raw).jsonObject }.getOrNull()
                }
            }, persist = { record -> synchronized(launchPreferencesLock) {
                val previous = preferences.getString(key, null)
                val legacy = preferences.getString(hostId, null)
                val saved = preferences.edit().putString(key, record?.toString()).remove(hostId).commit()
                // A failed commit may still change SharedPreferences' memory.
                if (!saved) preferences.edit().putString(key, previous).putString(hostId, legacy).commit()
                saved
            } })
        }
    }
}

/** 首屏本地读取的三种结果：有数据 / 完全没有本地缓存（新会话）/ 有缓存但缺一段。 */
internal enum class FirstPageOutcome { LOADED, NO_LOCAL_CACHE, GAP }

/**
 * 只有"有缓存但缺一段"才是真的缺口。
 *
 * 新会话（或缓存被清理过）本来就没有本地数据，等源端首屏即可——把它报成
 * "本地首屏存在缺口"会让每个新 Pi 会话在对话窗口顶部都挂一条错误，
 * 而这既不是用户的错也不是故障。
 */
internal fun firstPageOutcome(loaded: SessionGraph?, hasAnyLocalData: Boolean): FirstPageOutcome =
    when {
        loaded != null -> FirstPageOutcome.LOADED
        !hasAnyLocalData -> FirstPageOutcome.NO_LOCAL_CACHE
        else -> FirstPageOutcome.GAP
    }

internal object RemoteDesktopCapabilityStore {
    private fun key(hostId: String): String = "orbis.remoteDesktop.supported.$hostId"

    fun read(context: android.content.Context, hostId: String): Boolean? = runCatching {
        val prefs = context.getSharedPreferences(OrbisAppMode.PREFS_NAME, android.content.Context.MODE_PRIVATE)
        val k = key(hostId)
        if (!prefs.contains(k)) null else prefs.getBoolean(k, true)
    }.getOrNull()

    fun write(context: android.content.Context, hostId: String, supported: Boolean) {
        runCatching {
            context.getSharedPreferences(OrbisAppMode.PREFS_NAME, android.content.Context.MODE_PRIVATE)
                .edit()
                .putBoolean(key(hostId), supported)
                .apply()
        }
    }
}

internal class HostConnection(
    private val application: Application,
    private val scope: CoroutineScope,
    initial: HostPairing,
    private val stores: HostStores,
    private val deviceKeyPair: () -> X25519KeyPair,
    /** Reports refreshed LAN endpoints so the pairing store keeps the current address. */
    private val onPairingUpdated: (HostPairing) -> Unit,
) {
    /** The pairing this connection speaks for. LAN endpoints can change; the hostId cannot. */
    @Volatile
    var pairing: HostPairing = initial
        private set

    val hostId: String get() = pairing.hostId
    private val relay = RelayClient(
        bindPhysicalSocket = { sock -> bindUdpSocketToPhysicalNetwork(application, sock) },
        bindPhysicalIpv6Socket = { sock -> bindSecondaryPhysicalIpv6UdpSocket(application, sock) },
        resolveOnPhysicalNetwork = { host ->
            runCatching { findBestPhysicalNetwork(application)?.getByName(host) }.getOrNull()
        },
    )
    @Volatile private var negotiatingDeviceFeatures = false
    private val negotiatedDesktopGeneration = java.util.concurrent.atomic.AtomicInteger(0)
    @Volatile private var lastRequestedFeatures: List<String> = emptyList()
    @Volatile private var lastHostAdvertisedFeatures: Set<String> = emptySet()
    @Volatile private var hostSupportsPromptSuggestions = false

    fun syncPromptSuggestionsPreference(enabled: Boolean) {
        val current = lastRequestedFeatures
        if (current.isEmpty()) return
        val without = current.filterNot { it == DEVICE_FEATURE_PROMPT_SUGGESTIONS }
        val updated = if (enabled && hostSupportsPromptSuggestions) {
            without + DEVICE_FEATURE_PROMPT_SUGGESTIONS
        } else {
            without
        }
        if (updated != current) {
            lastRequestedFeatures = updated
            if (mutableState.value.e2eReady) {
                relay.renegotiateDeviceFeatures(updated)
            }
        }
    }

    private fun requestDesktopFeatureRenegotiation() {
        val advertised = lastHostAdvertisedFeatures
        val features = lastRequestedFeatures.ifEmpty {
            listOf(
                HOST_FEATURE_REMOTE_DESKTOP,
                HOST_FEATURE_DESKTOP_STAGE,
                HOST_FEATURE_DESKTOP_STAGE_PLUGINS,
                HOST_FEATURE_DESKTOP_NOTIFICATIONS,
                HOST_FEATURE_DESKTOP_HEVC,
                HOST_FEATURE_DESKTOP_MOMENTUM,
                HOST_FEATURE_SESSION_P2P,
            ).filter { advertised.isEmpty() || it in advertised }
        }
        relay.renegotiateDeviceFeatures(features)
    }

    internal var monotonicClockMs: () -> Long = {
        val boot = runCatching { android.os.SystemClock.elapsedRealtime() }.getOrDefault(0L)
        if (boot > 0L) boot else System.nanoTime() / 1_000_000L
    }

    val browserPreview = ChatFilePreview(scope, hostId, relay::sendFilePreviewControl, ::filePreviewPressure)
    val imageThumbnails = ChatImageThumbnails(scope, relay::sendFilePreviewControl)
    internal val remoteDesktop: RemoteDesktopController = RemoteDesktopController(
        scope = scope,
        hostId = hostId,
        sendControl = { payload ->
            relay.sendReadyDeviceMessage(payload) {
                val cur = mutableState.value
                cur.e2eReady && relay.hasE2eChannel() && cur.supportsRemoteDesktop && !negotiatingDeviceFeatures
            }
        },
        isReady = {
            val cur = mutableState.value
            cur.e2eReady && relay.hasE2eChannel() && cur.supportsRemoteDesktop && !negotiatingDeviceFeatures && (cur.connection == RelayConnection.ONLINE || cur.path == "lan" || cur.path == "p2p")
        },
        isTransportVerified = { relay.hasVerifiedForegroundChannel() },
        clockMs = { monotonicClockMs() },
        sendUploadChunk = { transferId, offset, bytes ->
            relay.sendUploadChunk(REMOTE_DESKTOP_BINARY_RUNTIME_ID, transferId, offset, bytes)
        },
        relayUrlProvider = { pairing.relayUrl },
        bindPhysicalSocket = { sock -> bindUdpSocketToPhysicalNetwork(application, sock) },
        bindPhysicalIpv6Socket = { sock -> bindSecondaryPhysicalIpv6UdpSocket(application, sock) },
        resolveOnPhysicalNetwork = { host ->
            runCatching { findBestPhysicalNetwork(application)?.getByName(host) }.getOrNull()
        },
        onRequestFeatureRenegotiation = ::requestDesktopFeatureRenegotiation,
        onDesktopNotification = { event ->
            notifier.showDesktopNotification(
                hostId = hostId,
                hostName = mutableState.value.hostName ?: pairing.hostName,
                event = event,
            )
        },
        iconCacheRootDirProvider = StageHostIconDiskStore.appRootDirProvider(application),
    ).also { controller ->
        relay.onForegroundPathVerified = { controller.onTransportVerified() }
    }

    fun openFilePreview(runtimeId: String, sessionId: String?, key: ChatFilePreview.Key, fullScreen: Boolean = false, thumbnail: ByteArray? = null) {
        val state = mutableState.value
        if (state.selectedRuntimeId == runtimeId && state.runtimes[runtimeId]?.sessionId == sessionId &&
            state.runtimes[runtimeId] != null && state.selectedOfflineSessionId == null) browserPreview.open(key, fullScreen = fullScreen, thumbnail = thumbnail)
    }

    fun openThumbnailPreview(runtimeId: String, sessionId: String?, key: ChatFilePreview.Key, data: ByteArray) {
        val state = mutableState.value
        if (state.selectedRuntimeId == runtimeId && state.runtimes[runtimeId]?.sessionId == sessionId &&
            state.runtimes[runtimeId] != null && state.selectedOfflineSessionId == null) browserPreview.openThumbnail(key, data)
    }

    private fun filePreviewPressure(): Boolean = mutableState.value.let { state ->
        state.sessionSyncCommands.isNotEmpty() || state.sessionSyncRequests.isNotEmpty() ||
            state.pendingSends.isNotEmpty() || state.runtimes.values.any { it.status == "running" }
    }
    private val configuredLaunchJournal = stores.configuredLaunchJournal(hostId, scope)

    fun loadSessionConfiguration(kind: String, cwd: String) {
        val current = mutableState.value
        if (!current.supportsSessionConfiguration(kind) || cwd.isBlank()) return
        val request = UUID.randomUUID().toString()
        updateState { it.copy(sessionConfiguration = SessionConfigurationState(kind, cwd, requestId = request)) }
        if (relay.sendDeviceMessage(buildJsonObject {
            put("type", "session.configuration.read"); put("protocolVersion", PROTOCOL_VERSION); put("requestId", request)
            put("agentKind", kind); put("cwd", cwd)
        })) configurationTimeout(request)
        else updateState { it.failConfigurationTransport(request, timedOut = false, legacyError = L10n.tr("配置未发送，请检查连接")) }
    }

    fun saveSessionConfiguration(values: SessionConfigurationValues) {
        val config = mutableState.value.sessionConfiguration
        val snapshot = config.snapshot ?: return
        if (snapshot.agentKind == "openclaw" || !mutableState.value.supportsSessionConfiguration(snapshot.agentKind)) return
        val request = UUID.randomUUID().toString()
        updateState { it.copy(sessionConfiguration = config.copy(requestId = request, proposed = values, error = null, launchError = null, waitingForLaunchJournal = false)) }
        if (relay.sendDeviceMessage(buildJsonObject {
            put("type", "session.configuration.save"); put("protocolVersion", PROTOCOL_VERSION); put("requestId", request)
            put("agentKind", snapshot.agentKind); put("cwd", snapshot.cwd); put("binding", snapshot.binding); put("revision", snapshot.revision)
            put("values", values.payload())
        })) configurationTimeout(request)
        else updateState { it.failConfigurationTransport(request, timedOut = false, legacyError = L10n.tr("配置未确认，请检查连接")) }
    }

    private fun configurationTimeout(request: String) {
        scope.launch {
            delay(20_000)
            updateState { it.failConfigurationTransport(request, timedOut = true, legacyError = L10n.tr("配置未确认，请刷新核对")) }
        }
    }

    private fun recoverConfiguredLaunch(targetId: String? = null) {
        scope.launch(Dispatchers.IO) { recoverConfiguredLaunchInBackground(targetId) }
    }

    private fun configuredLaunchAvailable(saved: JsonObject): Boolean =
        mutableState.value.supportsKimiCode(saved["agentKind"]?.jsonPrimitive?.contentOrNull, saved["sessionId"]?.jsonPrimitive?.contentOrNull)

    private suspend fun recoverConfiguredLaunchInBackground(targetId: String?) {
        val connectionGeneration = generation
        configuredLaunchJournal.awaitLoaded()
        val ids = configuredLaunchJournal.pending.mapNotNull { it["launchId"]?.jsonPrimitive?.contentOrNull }
        for ((index, id) in ids.withIndex()) {
            if (connectionGeneration != generation || !shouldConnect) return
            if (targetId != null && targetId != id) continue
            updateState { current ->
                val saved = configuredLaunchJournal.snapshot(id) ?: return@updateState current
                if (!canSendConfiguredLaunch(id, saved, connectionGeneration)) current
                else current.restoreConfiguredLaunchRecord(id, saved, System.currentTimeMillis(), show = false,
                    mayRestoreSelection = targetId == null && index == 0)
            }
            val saved = configuredLaunchJournal.snapshot(id) ?: continue
            if (!canSendConfiguredLaunch(id, saved, connectionGeneration)) continue
            val write = configuredLaunchJournal.updatePending(id) { it } ?: continue
            if (!write.await()) { configuredLaunchPersistenceFailed(id); continue }
            relay.sendReadyDeviceMessage(buildJsonObject {
                put("type", "session.launch.read"); put("protocolVersion", PROTOCOL_VERSION); put("requestId", id); put("launchId", id)
            }) { canSendConfiguredLaunch(id, saved, connectionGeneration) }
        }
    }

    private fun detachConfiguredLaunchSelection(state: RemoteState) {
        val previous = state.launching?.takeIf { it.following && it.configured } ?: return
        configuredLaunchJournal.updatePending(previous.requestId) { JsonObject(it + ("following" to JsonPrimitive(false))) }
    }

    private fun createConfiguredSession(kind: String, cwd: String, spawnMode: String? = null, firstMessage: String = ""): FirstSessionSubmission? {
        val connectionGeneration = generation
        val state = mutableState.value; val config = state.sessionConfiguration; val snapshot = config.snapshot
        if (!state.allowsAgentSource(kind) || kind == AGY_KIND && !state.canLaunchAgy() || kind == AGY_DESKTOP_KIND && !state.canLaunchAgyDesktop() || kind == GEMINI_WEB_KIND && !state.canLaunchGeminiWeb()) return null
        if (!state.supportsKimiCode(kind) || kind in setOf(KIMI_CODE_KIND, KIMI_CODE_DESKTOP_KIND) && !state.sessionConfigurationSupported) return null
        val admission = config.admitConfiguredLaunch(kind, cwd, configuredLaunchJournal.isLoaded)
        if (!admission.allowed) {
            if (config.requestId == null && config.error == null && (snapshot == null || snapshot.agentKind != kind || snapshot.cwd != cwd) &&
                state.e2eReady && state.supportsSessionConfiguration(kind) && cwd.isNotBlank()) {
                loadSessionConfiguration(kind, cwd)
                return null
            }
            updateState { it.copy(sessionConfiguration = it.sessionConfiguration.copy(error = admission.configuration.error,
                launchError = admission.configuration.launchError, waitingForLaunchJournal = admission.configuration.waitingForLaunchJournal)) }; return null
        }
        val confirmed = snapshot ?: return null
        lastSessionRestorer.cancel()
        val id = UUID.randomUUID().toString()
        val firstId = UUID.randomUUID().toString()
        val firstCommand = UUID.randomUUID().toString()
        val payload = state.configuredSessionLaunchRequest(id, confirmed, spawnMode)
        // Reserve in memory immediately, then persist off UI before writing to the transport.
        val journal = JsonObject(payload + mapOf("firstMessage" to JsonPrimitive(firstMessage), "firstMessageId" to JsonPrimitive(firstId), "firstCommandId" to JsonPrimitive(firstCommand)))
        val persisted = configuredLaunchJournal.reserve(journal) ?: return null
        val target = mapOf("type" to "new", "agentKind" to kind, "cwd" to cwd)
        // Copy only the admission fields; the remaining configuration may have advanced since it was read.
        updateState { current ->
            detachConfiguredLaunchSelection(current)
            current.copy(sessionActivateRequests = current.sessionActivateRequests + id,
                sessionConfiguration = current.sessionConfiguration.copy(launchError = null, waitingForLaunchJournal = false))
                .createLaunch(id, target, cwd.substringAfterLast('/'), System.currentTimeMillis(),
                    codexLaunchMode = payload["codexLaunchMode"]?.jsonPrimitive?.contentOrNull, configured = true).first
        }
        if (firstMessage.isNotBlank()) {
            val launch = mutableState.value.launch(id) ?: return null
            sendWhenReady(launch.placeholder, launch.placeholder, firstMessage, null, emptyList(), emptyList(),
                listOfNotNull(mutableState.value.ledger.operation(id)), firstId, firstCommand)
        }
        scope.launch(Dispatchers.IO) {
            if (!persisted.await()) { configuredLaunchPersistenceFailed(id); return@launch }
            sendConfiguredLaunchRequest(id, payload, connectionGeneration)
        }
        return FirstSessionSubmission(firstCommand.takeIf { firstMessage.isNotBlank() })
    }

    private fun canSendConfiguredLaunch(id: String, payload: JsonObject, connectionGeneration: Int): Boolean =
        connectionGeneration == generation && shouldConnect && mutableState.value.e2eReady &&
            mutableState.value.sessionConfigurationSupported && configuredLaunchAvailable(payload) && configuredLaunchJournal.acceptsResult(id)

    private fun sendConfiguredLaunchRequest(id: String, payload: JsonObject, connectionGeneration: Int) {
        if (relay.sendReadyDeviceMessage(payload) { canSendConfiguredLaunch(id, payload, connectionGeneration) }) {
            updateState { it.ledgerWritten(id, System.currentTimeMillis()) }
        } else updateState { current ->
            if (!configuredLaunchJournal.acceptsResult(id)) current
            else current.markConfiguredLaunchUnconfirmed(id)
        }
    }

    private fun configuredLaunchPersistenceFailed(id: String) {
        updateState { current ->
            if (!configuredLaunchJournal.acceptsResult(id)) current
            else current.markConfiguredLaunchUnconfirmed(id, L10n.tr("无法保存启动恢复记录，请重试"))
        }
    }

    private suspend fun receiveConfiguredLaunchResult(message: JsonObject, connectionGeneration: Int) {
        val id = (message["launchId"] as? JsonPrimitive)?.contentOrNull ?: return
        val saved = configuredLaunchJournal.snapshot(id) ?: return
        if (!canSendConfiguredLaunch(id, saved, connectionGeneration)) return
        when ((message["phase"] as? JsonPrimitive)?.contentOrNull) {
            "ready" -> {
                val session = (message["sessionId"] as? JsonPrimitive)?.takeIf { it.isString && it.content.isNotEmpty() } ?: return
                if (saved["sessionId"] != null && saved["sessionId"] != session) return
                val write = configuredLaunchJournal.updatePending(id) { JsonObject(it + ("sessionId" to session)) } ?: return
                if (!write.await()) { configuredLaunchPersistenceFailed(id); return }
                updateState { current ->
                    if (!canSendConfiguredLaunch(id, saved, connectionGeneration)) current
                    else current.restoreConfiguredLaunchRecord(id, saved, System.currentTimeMillis(), show = false).withConfiguredLaunchResult(message)
                }
                val current = mutableState.value
                device?.let { scheduleSessionGraphLoad(it, current.sessionSyncRequests.mapNotNull(current.runtimes::get)) }
            }
            "absent" -> {
                // Rollback can lose a Host receipt, not the native session we already identified.
                if (saved["sessionId"] != null) {
                    updateState { if (configuredLaunchJournal.acceptsResult(id)) it.markConfiguredLaunchUnconfirmed(id) else it }
                    return
                }
                val write = configuredLaunchJournal.updatePending(id) { it } ?: return
                if (!write.await()) { configuredLaunchPersistenceFailed(id); return }
                val wireKeys = setOf("type", "protocolVersion", "requestId", "launchId", "agentKind", "cwd", "binding", "revision", "values", "spawnMode", "codexLaunchMode")
                val payload = JsonObject(saved.filterKeys(wireKeys::contains))
                sendConfiguredLaunchRequest(id, payload, connectionGeneration)
            }
            "failed" -> {
                val error = (message["error"] as? JsonPrimitive)?.contentOrNull ?: L10n.tr("启动失败")
                val write = configuredLaunchJournal.reject(id, error) ?: return
                if (!write.await()) { configuredLaunchPersistenceFailed(id); return }
                updateState { current ->
                    if (!isRejectedConfiguredLaunch(id)) current else current.withConfiguredLaunchResult(message)
                }
            }
            "unknown" -> updateState { current ->
                if (canSendConfiguredLaunch(id, saved, connectionGeneration)) current.withConfiguredLaunchResult(message) else current
            }
        }
    }
    fun setAgentEnabled(kind: String, enabled: Boolean, confirmation: AgentDialReview? = null, expectedRevision: Long? = null) {
        updateState { state ->
            val revision = state.agentEnablementRevision
            if (revision == null || !state.agentDialCanEdit()) state else state.copy(agentDial =
                state.agentDial.enqueue(kind, enabled, state.agentEnablementRows, revision, confirmation, expectedRevision))
        }
        pumpAgentDial()
    }

    fun dismissAgentDialReview(review: AgentDialReview) {
        updateState { state -> if (state.agentDial.review == review) state.copy(agentDial = state.agentDial.copy(review = null)) else state }
        pumpAgentDial()
    }

    fun cancelQueuedAgentDial() = updateState { state ->
        if (state.agentDial.queue.isEmpty() && state.agentDial.review == null) state
        else state.copy(agentDial = state.agentDial.copy(queue = emptyList(), review = null))
    }

    fun refreshAgentEnablement() {
        val id = "agent-enablement:${UUID.randomUUID()}"
        val owner = generation
        updateState { state ->
            if (!state.e2eReady || !state.agentEnablementAvailable || state.agentDial.inFlight != null || state.agentDial.queue.isNotEmpty()) state
            else state.copy(agentDial = state.agentDial.copy(synchronized = false, inFlight = AgentDialRequest(id, null, null)))
        }
        if (mutableState.value.agentDial.inFlight?.id == id) sendAgentDial(id, owner, recoverOnFailure = false)
    }

    private fun pumpAgentDial() {
        val id = "agent-enablement:${UUID.randomUUID()}"
        val owner = generation
        updateState { state ->
            val revision = state.agentEnablementRevision
            if (revision == null || !state.agentDialCanEdit() || state.agentDial.queue.isEmpty()) state
            else state.copy(agentDial = state.agentDial.beginWrite(id, state.agentEnablementRows, revision))
        }
        if (mutableState.value.agentDial.inFlight?.id == id) sendAgentDial(id, owner, recoverOnFailure = true)
    }

    private fun sendAgentDial(id: String, owner: Int, recoverOnFailure: Boolean) {
        val request = mutableState.value.agentDial.inFlight?.takeIf { it.id == id } ?: return
        val choice = request.choice
        val payload = buildJsonObject {
            put("type", if (choice == null) "agent.enablement.read" else "agent.enablement.write")
            put("requestId", id); put("protocolVersion", PROTOCOL_VERSION)
            if (choice != null) {
                put("kind", choice.kind); put("enabled", choice.target); put("expectedRevision", request.revision!!)
                choice.review?.let { if (it.token == null) put("confirmDisable", true) else put("review", it.token) }
            }
        }
        fun fail() {
            if (owner != generation || mutableState.value.agentDial.inFlight?.id != id) return
            updateState { state -> if (state.agentDial.inFlight?.id != id) state else state.copy(agentDial = state.agentDial.copy(
                synchronized = false, queue = emptyList(), inFlight = null, review = null,
                notice = AgentDialNotice(choice?.kind, if (choice != null) "interrupted" else "readFailed", id))) }
            if (recoverOnFailure) refreshAgentEnablement()
        }
        if (!relay.sendReadyDeviceMessage(payload) { owner == generation && mutableState.value.agentDial.inFlight?.id == id }) fail()
        else scope.launch { delay(10_000); fail() }
    }

    private fun receiveAgentEnablement(message: JsonObject) {
        val type = (message["type"] as? JsonPrimitive)?.contentOrNull
        val id = (message["requestId"] as? JsonPrimitive)?.contentOrNull
        val result = (message["status"] as? JsonPrimitive)?.contentOrNull
        val incoming = parseAgentDialSnapshot(message["snapshot"] as? JsonObject)
        if (incoming == null || (type == "agent.enablement.result" && result !in setOf("applied", "conflict", "unchanged"))) return
        val timestamp = System.currentTimeMillis()
        updateState { it.withAgentDialSnapshot(incoming, id, result, timestamp) }
        pumpAgentDial()
    }

    private fun receiveAgentDialRejection(message: JsonObject) {
        val id = (message["requestId"] as? JsonPrimitive)?.contentOrNull ?: return
        val structured = if (message["type"]?.jsonPrimitive?.contentOrNull == "agent.enablement.review") parseAgentDialReview(message["review"] as? JsonObject) else null
        val code = (message["code"] as? JsonPrimitive)?.contentOrNull
        updateState { it.withAgentDialRejection(id, structured, code) }
        pumpAgentDial()
    }

    fun refreshAgentExtensions() {
        val id = "agent-extensions:${UUID.randomUUID()}"
        val owner = generation
        updateState { state ->
            if (!state.e2eReady || !state.agentExtensions.available || state.agentExtensions.requestId != null) state
            else state.copy(agentExtensions = state.agentExtensions.copy(requestId = id, notice = null))
        }
        if (mutableState.value.agentExtensions.requestId != id) return
        val payload = buildJsonObject {
            put("type", "agent.extensions.read")
            put("requestId", id)
            put("protocolVersion", PROTOCOL_VERSION)
        }
        sendAgentExtensionPayload(id, owner, payload)
    }

    fun toggleExtensionMcp(serverId: String, target: String, enabled: Boolean) {
        val id = "agent-extensions:${UUID.randomUUID()}"
        val owner = generation
        var expectedRev: Long? = null
        updateState { state ->
            val rev = state.agentExtensions.snapshot?.revision
            if (!state.e2eReady || !state.agentExtensions.available || state.agentExtensions.requestId != null || rev == null) state
            else {
                expectedRev = rev
                state.copy(agentExtensions = state.agentExtensions.copy(requestId = id, notice = null))
            }
        }
        val rev = expectedRev ?: return
        if (mutableState.value.agentExtensions.requestId != id) return
        val payload = buildJsonObject {
            put("type", "agent.extensions.mcp.toggle")
            put("requestId", id)
            put("protocolVersion", PROTOCOL_VERSION)
            put("serverId", serverId)
            put("target", target)
            put("enabled", enabled)
            put("expectedRevision", rev)
        }
        sendAgentExtensionPayload(id, owner, payload)
    }

    fun toggleExtensionSkill(skillId: String, target: String, enabled: Boolean) {
        val id = "agent-extensions:${UUID.randomUUID()}"
        val owner = generation
        var expectedRev: Long? = null
        updateState { state ->
            val rev = state.agentExtensions.snapshot?.revision
            if (!state.e2eReady || !state.agentExtensions.available || state.agentExtensions.requestId != null || rev == null) state
            else {
                expectedRev = rev
                state.copy(agentExtensions = state.agentExtensions.copy(requestId = id, notice = null))
            }
        }
        val rev = expectedRev ?: return
        if (mutableState.value.agentExtensions.requestId != id) return
        val payload = buildJsonObject {
            put("type", "agent.extensions.skill.toggle")
            put("requestId", id)
            put("protocolVersion", PROTOCOL_VERSION)
            put("skillId", skillId)
            put("target", target)
            put("enabled", enabled)
            put("expectedRevision", rev)
        }
        sendAgentExtensionPayload(id, owner, payload)
    }

    fun resyncAgentExtensions(target: String? = null) {
        val id = "agent-extensions:${UUID.randomUUID()}"
        val owner = generation
        var expectedRev: Long? = null
        updateState { state ->
            val rev = state.agentExtensions.snapshot?.revision
            if (!state.e2eReady || !state.agentExtensions.available || state.agentExtensions.requestId != null || rev == null) state
            else {
                expectedRev = rev
                state.copy(agentExtensions = state.agentExtensions.copy(requestId = id, notice = null))
            }
        }
        val rev = expectedRev ?: return
        if (mutableState.value.agentExtensions.requestId != id) return
        val payload = buildJsonObject {
            put("type", "agent.extensions.resync")
            put("requestId", id)
            put("protocolVersion", PROTOCOL_VERSION)
            put("expectedRevision", rev)
            if (!target.isNullOrBlank()) put("target", target)
        }
        sendAgentExtensionPayload(id, owner, payload)
    }

    private fun sendAgentExtensionPayload(id: String, owner: Int, payload: JsonObject) {
        fun fail() {
            if (owner != generation || mutableState.value.agentExtensions.requestId != id) return
            updateState { state ->
                if (state.agentExtensions.requestId != id) state
                else state.copy(agentExtensions = state.agentExtensions.copy(
                    requestId = null,
                    notice = L10n.tr("扩展设置尚未确认，请重试"),
                ))
            }
        }
        if (!relay.sendReadyDeviceMessage(payload) { owner == generation && mutableState.value.agentExtensions.requestId == id }) fail()
        else scope.launch { delay(10_000); fail() }
    }

    private fun receiveAgentExtensions(message: JsonObject) {
        val type = (message["type"] as? JsonPrimitive)?.contentOrNull
        val id = (message["requestId"] as? JsonPrimitive)?.contentOrNull
        val status = (message["status"] as? JsonPrimitive)?.contentOrNull
        val noticeMsg = (message["message"] as? JsonPrimitive)?.contentOrNull
        val incoming = parseAgentExtensionsSnapshot(message["snapshot"] as? JsonObject) ?: return
        if (type == "agent.extensions.result" && status !in setOf("applied", "conflict", "unchanged")) return
        updateState { state ->
            state.copy(agentExtensions = state.agentExtensions.withSnapshot(incoming, id, status, noticeMsg))
        }
    }

    private fun receiveAgentExtensionsError(message: JsonObject) {
        val id = (message["requestId"] as? JsonPrimitive)?.contentOrNull ?: return
        val detail = (message["message"] as? JsonPrimitive)?.contentOrNull ?: L10n.tr("无法读取或保存扩展设置")
        updateState { state ->
            if (state.agentExtensions.requestId != id) state
            else state.copy(agentExtensions = state.agentExtensions.copy(requestId = null, notice = detail))
        }
    }

    private val reducer = RelayReducer(publishHome = false)
    private val notifier = stores.notifier
    private val replyCompletionObserver = ReplyCompletionObserver()
    private val sessionCatalogStore = SessionCatalogStore(application, initial.hostId)
    private val sessionGraphStore = stores.sessionGraph
    private val draftStore = stores.draft
    private val artifactDownloadStore get() = stores.downloads
    private val artifactUploadStore get() = stores.uploads
    private val lastSessionStore = stores.lastSession
    private val pullDownloads = PullDownloads(
        read = { transferId, requestId, offset, length ->
            relay.readArtifact(transferId, requestId, offset, length)
        },
        finish = ::completePull,
    )
    /** 上传数据的锁：`file.upload.read` 的应答在 IO 线程读写源流，与帧消费互斥。 */
    private val uploadLock = Any()
    /** uploadId → 最近一次收到 Host 的 read。超过阈值没动静，说明 Host 已经不认识这个句柄了。 */
    private val uploadLastReadAt = mutableMapOf<String, Long>()
    /** taskId → 最近一次（重新）advertise init 的时刻。 */
    private val uploadLastAdvertiseAt = mutableMapOf<String, Long>()
    private val messageJson = Json { ignoreUnknownKeys = true }
    private val mutableState = MutableStateFlow(
        RemoteState(
            deviceId = initial.deviceId,
            hostId = initial.hostId,
            hostName = initial.hostName,
            lastConfirmedRemoteDesktop = RemoteDesktopCapabilityStore.read(application, initial.hostId),
        ),
    )
    val state: StateFlow<RemoteState> = mutableState.asStateFlow()

    private val device: DeviceCredential = initial.credential()
    private var reconnectJob: Job? = null
    private val appForegroundLock = Any()
    private var backgroundGraceGeneration = 0L
    private var backgroundGraceJob: Job? = null
    private var backgroundedAtMs = 0L
    private var backgroundGraceLimitMs = 0L
    private var backgroundGraceExpired = false
    @Volatile private var wasAppBackgrounded = false
    /** ADR-0049：接受后 Runtime 一直空闲时没有新事件，到期后自己再核对一次。 */
    private var pendingSendCheckJob: Job? = null
    private var reconnectDelayMs = 500L
    @Volatile private var shouldConnect = true

    /**
     * 已发出 pair 帧、正在等 Host 的 pair-accept。这期间必须独占连接：
     * `connect()` 的第一步就是 `disconnect()`，残留的自动重连（退避可能已涨到几秒）一响就会
     * 把刚建立的配对连接掐掉——配对永远收不到确认，而凭据如果已落盘，APP 就会停在
     * 「已连接但没有加密材料」的半配对状态，用户还回不到配对页。
     */
    @Volatile
    private var pairingAwaitingAccept = false
    @Volatile private var generation = 0
    private val catalogWriteLock = Mutex()
    /** Serializes inbound cache commits and remote scheduling effects. */
    private val relayStateLock = Mutex()
    /** Pure state publication only; neither decrypting queries nor SQLite writes hold it. */
    private val stateWriterLock = Any()
    private val botRequests = HostBotRequests()
    @Volatile private var transferFeedbackScope = TransferFeedbackScope()
    private val modelInterestLock = Any()
    private var modelInterests = ModelInterests()
    @Volatile private var preferCompactState = true
    /** ADR-0076: filtered device.ready answered with `device.features`; applied only if no full view follows. */
    @Volatile private var expectedMessageDisplayVersion: Int? = null
    @Volatile private var preferDeltaState = true
    private val menuOptions = MenuOptionsLoader()
    private val sharedSessionContent = SharedSessionContent()

    fun setMenuOptionInterest(runtimeId: String, name: String?) {
        if (name == null) { menuOptions.cancel(); return }
        val command = mutableState.value.capabilities[runtimeId]?.commands?.find { it.name == name } ?: return
        updateState { it.copy(menuOptionErrors = it.menuOptionErrors - (runtimeId + ":" + name)) }
        menuOptions.start(runtimeId, command)?.let(::sendMenuOptionRequest)
    }

    private fun sendMenuOptionRequest(request: JsonObject) {
        val id = request["requestId"]!!.jsonPrimitive.content
        val sent = relay.sendDeviceMessage(request)
        scope.launch {
            if (sent) delay(12_000)
            if (menuOptions.expire(id)) updateState { it.copy(menuOptionErrors = it.menuOptionErrors + (request["runtimeId"]!!.jsonPrimitive.content + ":" + request["commandName"]!!.jsonPrimitive.content to L10n.tr("命令选项读取失败，请重新打开菜单"))) }
        }
    }
    private val sessionLoads = SessionLoadQueue()
    private val historyPageSize = 30
    private val previewPageSize = 30
    private val automaticHistoryLock = Any()
    private val automaticHistoryProgress = mutableMapOf<String, SessionHistoryPrefetch>()
    @Volatile private var historyWindowRequestId: String? = null
    @Volatile private var historyWindowSupported = false
    @Volatile private var processFoldSupported = false
    private data class PendingProcessExpand(
        val runtimeId: String,
        val sessionId: String,
        val anchorEntryId: String,
        val firstEntryId: String,
        val connectionGeneration: Int,
    )
    private val pendingProcessExpands = java.util.concurrent.ConcurrentHashMap<String, PendingProcessExpand>()
    @Volatile private var visibleHistoryRuntimeId: String? = null
    private val historyInterest = HistoryWindowInterest()
    private val historyReconcileSchedules = java.util.concurrent.ConcurrentHashMap<String, ReadReconcileSchedule>()

    private fun historyReconcileSchedule(runtimeId: String): ReadReconcileSchedule = historyReconcileSchedules.getOrPut(
        "$runtimeId\u0000${mutableState.value.runtimes[runtimeId]?.sessionId ?: ""}"
    ) { ReadReconcileSchedule() }

    fun reconcileRuntime(runtimeId: String) {
        sendHistoryInterest()
        if (visibleHistoryRuntimeId == runtimeId && mutableState.value.selectedRuntimeId == runtimeId &&
            historyReconcileSchedule(runtimeId).claim(System.currentTimeMillis())) refreshRuntime(runtimeId)
    }
    private val notificationSyncJobs = mutableMapOf<String, Job>()
    private val sentChangeRequests = mutableSetOf<String>()
    private data class ChangeWindow(val runtimeId: String, val sessionId: String, val epoch: String?,
                                    val generation: Int, val entries: List<String>, val turns: List<String>)
    private val changeWindow = MutableStateFlow<ChangeWindow?>(null)
    private val changeRequestLock = Mutex()
    private val homePresentationJob = scope.launch(Dispatchers.Default) {
        val worker = HomePresentationWorker()
        mutableState.map { HomePresentationRequest(it, AppLocalization.language) }.distinctUntilChanged().conflate().collect { input ->
            val cards = worker.resolve(input) ?: return@collect
            if (cards === mutableState.value.homeSnapshot) return@collect
            updateState { current ->
                if (input.language != AppLocalization.language || !input.matches(current)) current
                else current.copy(homeSnapshot = cards)
            }
        }
    }
    private val changeSummaryJob = scope.launch(Dispatchers.Default) {
        var attempted: ChangeWindow? = null
        var demandScope: String? = null
        val demandEntries = linkedSetOf<String>()
        val demandTurns = linkedSetOf<String>()
        combine(changeWindow, mutableState) { window, state -> window to state }.collect { (requested, state) ->
            if (requested == null) return@collect
            val scope = "${state.hostId}:${requested.runtimeId}:${requested.sessionId}:${requested.epoch}:${requested.generation}"
            if (demandScope != scope) {
                demandScope = scope; demandEntries.clear(); demandTurns.clear(); attempted = null
            }
            demandEntries.addAll(requested.entries)
            demandTurns.addAll(requested.turns)
            while (demandEntries.size > 4096) demandEntries.remove(demandEntries.first())
            while (demandTurns.size > 2048) demandTurns.remove(demandTurns.first())
            val window = requested.copy(entries = demandEntries.toList(), turns = demandTurns.toList())
            if (state.selectedRuntimeId != window.runtimeId || generation != window.generation ||
                state.agentModelEpoch != window.epoch || state.runtimes[window.runtimeId]?.sessionId != window.sessionId ||
                state.connection != RelayConnection.ONLINE || !state.e2eReady) return@collect
            val runtime = state.runtimes[window.runtimeId] ?: return@collect
            if (isKimiCode(runtime.agentKind, runtime.runtimeId)) return@collect
            val old = state.turnChanges[window.runtimeId] ?: TurnChangesState()
            if (old.error != null && attempted == window) return@collect
            val agent = ToolAgent(state.hostId ?: return@collect, runtime.agentKind ?: return@collect, window.sessionId)
            if (old.requestMissing(agent, window.entries, window.turns) !== old) {
                attempted = window
                updateState { current ->
                    if (current.selectedRuntimeId != window.runtimeId || generation != window.generation ||
                        current.agentModelEpoch != window.epoch || current.runtimes[window.runtimeId]?.sessionId != window.sessionId) current
                    else current.copy(turnChanges = current.turnChanges + (window.runtimeId to
                        (current.turnChanges[window.runtimeId] ?: TurnChangesState()).requestMissing(agent, window.entries, window.turns)))
                }
            }
            flushChangeRequests()
        }
    }


    fun syncNotifications(runtimeId: String) {
        notificationSyncJobs.remove(runtimeId)?.cancel()
        val job = scope.launch(start = CoroutineStart.LAZY) {
            val receipt = mutableState.value.notificationReceipts[runtimeId] ?: 0
            val epoch = mutableState.value.notificationEpoch
            for (pause in listOf(0L, 1_000L, 3_000L)) {
                if (pause > 0) delay(pause)
                val current = mutableState.value
                if (!current.e2eReady || current.notificationEpoch != epoch ||
                    (current.notificationReceipts[runtimeId] ?: 0) != receipt) break
                relay.sendDeviceMessage(buildJsonObject {
                    put("type", "notification.sync"); put("protocolVersion", PROTOCOL_VERSION); put("runtimeId", runtimeId)
                })
            }
        }
        notificationSyncJobs[runtimeId] = job
        job.invokeOnCompletion { if (notificationSyncJobs[runtimeId] === job) notificationSyncJobs.remove(runtimeId) }
        job.start()
    }

    /** ADR-0049 §6.6 `dismiss`：横幅立即隐藏，只影响本设备；写入后立即读取一次，作为因果晚于关闭的核对点。 */
    fun dismissNotification(runtimeId: String, notificationId: String) {
        val epoch = mutableState.value.notificationEpoch ?: return
        val opId = UUID.randomUUID().toString()
        var created = false
        updateState { state ->
            val (next, creation) = state.createDismiss(opId, runtimeId, notificationId, System.currentTimeMillis())
            created = creation is LedgerCreation.Created
            if (created) next else state
        }
        if (!created) return
        val sent = relay.sendDeviceMessage(buildJsonObject {
            put("type", "notification.dismiss"); put("protocolVersion", PROTOCOL_VERSION)
            put("runtimeId", runtimeId); put("hostEpoch", epoch); put("notificationId", notificationId)
        })
        if (!sent) { updateState { it.copy(ledger = it.ledger.remove(opId)) }; return }
        syncNotifications(runtimeId)
        updateState { it.dismissWritten(opId, System.currentTimeMillis()) }
    }

    /** 握手看门狗超时：连上中继后多久还没等到加密通道就认定「电脑没在听」（spec §5）。 */
    private val e2eHandshakeTimeoutMs = 8_000L

    /** 配对看门狗超时：pair 帧发出后多久没等到 pair-accept 就认定这次配对没成。 */
    private val pairingAcceptTimeoutMs = 10_000L

    /** 本次连接已经就「握手没成」提示过一次，避免每次自动重连都弹同一句话。 */
    private var handshakeStalled = false

    /** MH-02: a restored cache remains eligible for handover until live chat or user navigation. */
    private val lastSessionRestorer = LastSessionRestorer()
    private var lastSessionToRestore: LastSession? = null

    /** Local execution handles, keyed by logical ID; first-page/history share one cleanup rule. */
    private val historyJobs = mutableMapOf<String, Job>()
    /** Serializes all text events from one WebSocket connection in arrival order. */
    private var relayEventJob: Job? = null
    private var startupJob: Job? = null
    private var launchJournalJob: Job? = null
    @Volatile private var cacheReady = false

    init {
        startupJob = scope.launch {
            configuredLaunchJournal.awaitLoaded()
            // Hydrate before connecting so a late disk result cannot overwrite a live catalog.
            // Cancellation/shutdown must also prevent a slow read from opening a new socket.
            val restored = loadHostCache {
                artifactDownloadStore.trimCache()
                val cached = RemoteState(hostId = pairing.hostId,
                    sessions = sessionCatalogStore.load(device, pairing.hostId).associateBy(SessionCatalogEntry::sessionId),
                    lastDownloadBrowserPath = stores.downloadBrowserPaths.load(hostId),
                    downloads = artifactDownloadStore.load()
                        .filter { it.hostId == pairing.hostId || it.hostId == null && it.transferRuntimeId == pairing.hostId }
                        .associateBy(ArtifactDownload::taskId),
                    uploads = artifactUploadStore.load().filter { it.hostId == pairing.hostId }.associateBy(UploadTask::taskId))
                // V17: restore waiting copies before the connection's automatic resume runs.
                draftStore.restoreWaiting()
                lastSessionToRestore = lastSessionStore.load(pairing.hostId)
                cached
            }
            if (!shouldConnect) return@launch
            // SC106: every journal change reconciles warnings that wait on it. Started after
            // construction (the cache load above resumes on a later dispatch).
            launchJournalJob = scope.launch(Dispatchers.Default) { configuredLaunchJournal.changes.collect { updateState { it } } }
            updateState { current -> current.copy(
                sessions = restored.sessions + current.sessions,
                unifiedCodexHistory = if (!current.homeDirectoryReceived && current.agentModelEpoch == null) {
                    current.unifiedCodexHistory || restored.unifiedCodexHistory
                } else current.unifiedCodexHistory,
                downloads = restored.downloads + current.downloads,
                uploads = restored.uploads + current.uploads,
                lastDownloadBrowserPath = restored.lastDownloadBrowserPath,
                awaitingInitialRestore = lastSessionToRestore != null,
            ) }
            cacheReady = true
            scheduleSessionCatalogSave()
            connect(device)
        }
        // 掉线重连 / APP 重启后回到上次打开的会话（spec 第 16 行、§14 B7）。
        // 放在状态流上而不是消息处理里：恢复要在「Runtime 目录已就绪」之后才可能成功，
        // 而目录可能来自中继的第一份 device.ready（此时还没有 Pi runtime）之后才补齐。
        scope.launch {
            mutableState.collect { current ->
                val abandoned = synchronized(historyJobs) {
                    historyJobs.filterKeys { mutableState.value.historyReads[it]?.phase?.active != true }.values.toList()
                }
                abandoned.forEach(Job::cancel)
                if ((!lastSessionRestorer.settled || current.awaitingInitialRestore) && current.connection == RelayConnection.ONLINE) {
                    maybeRestoreLastSession(current)
                }
            }
        }
        // ADR-0049 §7 L8：账本自己不计时；到最近的期限时交给账本处理。
        scope.launch {
            mutableState.map { it.nextOperationDeadline }.distinctUntilChanged().collectLatest { deadline ->
                if (deadline == null) return@collectLatest
                delay((deadline - System.currentTimeMillis()).coerceAtLeast(0) + 10)
                updateState { it.ledgerTick(System.currentTimeMillis()) }
            }
        }
        // 接收方驱动的下载调度（ADR-0005）：周期性 tick 负责超时重传与补窗。
        scope.launch {
            while (true) {
                delay(PULL_TICK_MS)
                if (!cacheReady) continue
                // sync 也可能收尾完整的续传文件：SHA-256 校验和发布不能占用 UI 线程。
                withContext(Dispatchers.IO) {
                    runCatching { tickPullSchedulers() }
                        .onFailure { Log.e(RELOAD_TRACE_TAG, "pull.tick_failed", it) }
                }
                runCatching { reAdvertiseStalledUploads() }
                    .onFailure { Log.e(RELOAD_TRACE_TAG, "upload.reevaluate_failed", it) }
            }
        }
        scope.launch(Dispatchers.IO) {
            while (true) {
                delay(1_000)
                try {
                    catalogReads.tick()
                    advanceCatalogModelRead()
                    relayStateLock.withLock { runSessionSyncScheduler() }
                } catch (error: CancellationException) {
                    throw error
                } catch (error: Exception) {
                    Log.e(RELOAD_TRACE_TAG, "session.sync.scheduler_failed", error)
                }
            }
        }
    }

    // ── 进程激活（spec §8）───────────────────────────────────────────────────
    // 这些消息是设备级 E2E 载荷，与 runtime.command 共用同一条密文 data 通道。

    /** 拉取电脑上的全部会话索引，合并进侧栏目录（连接建立后自动调一次）。 */
    @Volatile private var supportsCatalogScope = false
    private var catalogFallbackJob: Job? = null

    fun refreshSessions() {
        val current = mutableState.value
        if (current.agentStateSnapshots.values.any { it.scope == "host" && it.domains["catalog"]?.availability == "ready" }) {
            refreshHostModel()
            return
        }
        if (catalogFallbackJob?.isActive == true) return
        val connectionGeneration = generation
        val paired = device
        // FT-G11: prefer one model authority. A truly old/unresponsive Host gets
        // the legacy read after the bounded model wait, not a duplicate bootstrap.
        catalogFallbackJob = scope.launch {
            delay(20_000)
            if (connectionGeneration != generation || paired != device) return@launch
            if (mutableState.value.agentStateSnapshots.values.none { it.scope == "host" && it.domains["catalog"]?.availability == "ready" })
                requestLegacySessions()
        }
    }

    private fun requestLegacySessions() {
        val requestId = UUID.randomUUID().toString()
        sendSessionPayload(
            requestId = requestId,
            payload = buildJsonObject {
                put("type", "session.list")
                // 版本号只走常量：写死字面量会在协议升级时静默失效——Host 的
                // `DeviceE2ePayloadSchema` 只认当前版本，不匹配就整条载荷丢弃（`parseDevicePayload`
                // 返回 undefined），手机侧表现为「请求发出去了、永远没有回音」。
                put("protocolVersion", PROTOCOL_VERSION)
                put("requestId", requestId)
            },
            register = { it.copy(
                sessionListRequests = it.sessionListRequests + requestId, sessionListError = null,
                sessionListRequestEpochs = it.sessionListRequestEpochs + (requestId to it.sessionListEpoch),
            ) },
            rollback = { it.copy(
                sessionListRequests = it.sessionListRequests - requestId,
                sessionListRequestEpochs = it.sessionListRequestEpochs - requestId,
            ) },
        )
    }

    fun setAgentModelInterest(runtimeId: String, owner: String, domains: List<String>) {
        val changed = synchronized(modelInterestLock) {
            val next = modelInterests.replacing(runtimeId, owner, domains.toSet())
            (next != modelInterests).also { modelInterests = next }
        }
        if (changed) refreshAgentModel(runtimeId)
    }

    /** Reads replace the scope's interest; cached versions remain available for reopening. */
    fun refreshHostModel(domains: List<String> = HOME_HOST_MODEL_DOMAINS, force: Boolean = false) {
        catalogReads.retryFailed()
        val reset = "catalog" in domains && mutableState.value.agentCatalogRange?.error != null
        if (reset) {
            catalogPageWanted = catalogVisible; catalogRecovered = false
            updateState { it.copy(agentCatalogRange = null, agentCatalogRangeRequest = null) }
        }
        directoryReconcile.started(System.currentTimeMillis())
        requestModel("host", (HOME_HOST_MODEL_DOMAINS + domains).distinct(), force = force || reset)
        if ("catalog" in domains) requestCatalogPage()
    }

    private val directoryReconcile = ReadReconcileSchedule()

    fun reconcileHostModel() {
        val current = mutableState.value
        if (current.connection != RelayConnection.ONLINE || !current.e2eReady) return
        if (directoryReconcile.claim(System.currentTimeMillis())) refreshHostModel()
    }

    fun refreshAgentModel(runtimeId: String, force: Boolean = false) {
        val current = mutableState.value
        val runtime = current.runtimes[runtimeId] ?: return
        val sessionId = runtime.sessionId ?: return
        val domains = synchronized(modelInterestLock) { modelInterests.agentDomains(runtime) }
        requestModel("agent", domains, runtimeId, sessionId,
            runtime.agentKind ?: current.sessions[sessionId]?.agentKind, force)
    }

    fun refreshHome() {
        val current = mutableState.value
        if (!current.e2eReady || !current.homeDirectoryReceived || current.runtimes.values.any { it.sessionId.isNullOrBlank() }) {
            updateState { it.markReconnecting() }
            connect(device)
            return
        }
        refreshSessions()
        refreshHostModel()
        current.runtimes.keys.forEach { refreshAgentModel(it, force = true) }
    }

    private fun requestModel(
        modelScope: String,
        domains: List<String>,
        runtimeId: String? = null,
        sessionId: String? = null,
        agentKind: String? = null,
        force: Boolean = false,
    ) {
        val current = mutableState.value
        if (current.connection != RelayConnection.ONLINE || current.hostId.isNullOrBlank() || !current.e2eReady) return
        val key = listOf(modelScope, agentKind.orEmpty(), sessionId ?: runtimeId.orEmpty()).joinToString("|")
        val now = System.currentTimeMillis()
        val existingReads = current.agentStateReads.filterValues {
            it.scope == modelScope && it.runtimeId == runtimeId && it.sessionId == sessionId
        }
        if (!force && existingReads.values.any { it.matchesInterest(domains, now) }) return
        val subscribedDomains = domains.distinct()
        val requestId = UUID.randomUUID().toString()
        val stateFormat = if (preferDeltaState) "compact-v2" else if (modelScope == "agent" && preferCompactState) "compact-v1" else null
        val read = AgentStateRead(key, modelScope, subscribedDomains.toSet(), runtimeId, sessionId, agentKind, sentAt = now, stateFormat = stateFormat)
        updateState { it.copy(agentStateRequests = it.agentStateRequests - existingReads.keys + requestId,
            agentStateReads = it.agentStateReads - existingReads.keys + (requestId to read)) }
        val snapshot = current.agentStateSnapshots[key]
        val body = buildJsonObject {
            put("type", "agent.state.request")
            put("protocolVersion", PROTOCOL_VERSION)
            put("requestId", requestId)
            put("scope", modelScope)
            put("subscribe", true)
            if (modelScope == "host" && supportsCatalogScope && "catalog" in subscribedDomains) put("includeArchived", false)
            stateFormat?.let { put("stateFormat", it) }
            runtimeId?.let { put("runtimeId", it) }
            sessionId?.let { put("sessionId", it) }
            agentKind?.let { put("agentKind", it) }
            put("domains", buildJsonArray { subscribedDomains.forEach { add(it) } })
            put("known", buildJsonArray {
                snapshot?.takeIf { it.stateFormat == stateFormat }?.domains?.values?.filter { it.domain in subscribedDomains && (!force || it.domain !in domains) }?.forEach { domain ->
                    add(buildJsonObject { put("domain", domain.domain); put("modelEpoch", domain.modelEpoch); put("revision", domain.revision) })
                }
            })
        }
        val sent = relay.sendDeviceMessage(body)
        if (sent && modelScope == "host" && "catalog" in domains) catalogModelRead = CatalogModelRead(requestId, body, now)
        if (!sent) {
            updateState { state ->
                val settled = if (modelScope == "host" && "providers" in subscribedDomains) {
                    state.settleProviderDomainRead().copy(agentStateReads = state.agentStateReads - requestId)
                } else {
                    state.failHomeRead(requestId, L10n.tr("会话读取未能发送，请重试"))
                }
                settled.copy(agentStateRequests = settled.agentStateRequests - requestId)
            }
        }
        if (sent && modelScope == "host" && "providers" in subscribedDomains) scope.launch {
            delay(20_000)
            updateState { state ->
                val pending = state.agentStateReads[requestId]
                if (pending?.pendingDomains?.contains("providers") == true) {
                    state.settleProviderDomainRead().copy(
                        agentStateReads = state.agentStateReads +
                            (requestId to pending.copy(pendingDomains = pending.pendingDomains - "providers")),
                    )
                } else state
            }
        }
        if (sent && modelScope == "agent") scope.launch {
            delay(12_000)
            updateState { state ->
                if (state.agentStateReads[requestId]?.pendingDomains?.any { it in HOME_MODEL_DOMAINS } == true &&
                    state.agentStateSnapshots.values.none { it.requestId == requestId && it.error != null })
                    state.failHomeRead(requestId, L10n.tr("会话读取超时，请重试")) else state
            }
        }
    }

    @Volatile private var catalogVisible = false
    private data class CatalogModelRead(val id: String, val body: JsonObject, val started: Long, val retried: Boolean = false)
    @Volatile private var catalogModelRead: CatalogModelRead? = null
    private fun advanceCatalogModelRead() {
        val read = catalogModelRead ?: return
        val current = mutableState.value
        val owner = current.agentStateReads[read.id]
        if (owner == null || "catalog" !in owner.pendingDomains || !current.e2eReady) {
            if (catalogModelRead === read) catalogModelRead = null
            return
        }
        val elapsed = System.currentTimeMillis() - read.started
        fun failed() = updateState { state ->
            if (state.agentStateReads[read.id]?.pendingDomains?.contains("catalog") != true) state else {
                val previous = state.agentStateSnapshots[owner.key]
                val snapshot = previous?.copy(requestId = read.id, error = "catalog_timeout")
                    ?: AgentStateSnapshotView(owner.key, "host", read.id, error = "catalog_timeout")
                state.copy(agentStateRequests = state.agentStateRequests - read.id,
                    agentStateReads = state.agentStateReads + (read.id to owner.copy(pendingDomains = emptySet())),
                    agentStateSnapshots = state.agentStateSnapshots + (owner.key to snapshot))
            }
        }
        if (elapsed >= 45_000) { if (catalogModelRead === read) catalogModelRead = null; failed(); return }
        if (elapsed >= 25_000 && !read.retried && catalogModelRead === read) {
            catalogModelRead = read.copy(retried = true)
            if (!relay.sendDeviceMessage(read.body)) { catalogModelRead = null; failed() }
        }
    }
    private var catalogQuery = CatalogQuery()
    private val catalogReads by lazy {
        CatalogViewReads(relay::sendDeviceMessage, { result, rows ->
            updateState { it.withCatalogQuery(result, rows) }
            if (rows.isNotEmpty() || result.coversActiveCodex(mutableState.value.agentCatalogRange)) scheduleSessionCatalogSave()
        })
    }

    fun setCatalogQuery(query: CatalogQuery) {
        catalogQuery = query
        catalogReads.setView(query.takeIf { catalogVisible })
    }
    @Volatile private var catalogPageWanted = false
    private var catalogPageJob: Job? = null
    private var catalogRecovered = false

    fun setCatalogVisible(visible: Boolean) {
        if (visible && !catalogVisible) catalogRecovered = false
        catalogVisible = visible
        catalogReads.setView(catalogQuery.takeIf { visible })
        if (!visible) {
            catalogPageWanted = false; catalogPageJob?.cancel()
            updateState { it.copy(agentCatalogRangeRequest = null) }
        }
    }

    fun loadNextCatalogPage() {
        if (!catalogVisible) return
        if (catalogReads.supported) { catalogReads.needMore(); return }
        catalogPageWanted = true
        requestCatalogPage()
    }

    /** Continue only a demanded page; the UI requests another when its viewport needs it. */
    private fun requestCatalogPage() {
        if (catalogReads.supported) return
        val current = mutableState.value
        if (!catalogVisible || current.connection != RelayConnection.ONLINE || current.hostId.isNullOrBlank() || !current.e2eReady) return
        val range = current.agentCatalogRange ?: return
        if (range.error != null) {
            if (range.error != "snapshot_changed" || catalogRecovered) { catalogPageWanted = false; return }
            catalogRecovered = true
            updateState { it.copy(agentCatalogRange = null, agentCatalogRangeRequest = null) }
            requestModel("host", listOf("catalog"), force = true)
            return
        }
        if (!catalogPageWanted || current.agentCatalogRangeRequest != null) return
        val cursor = range.nextCursor ?: return
        val now = System.currentTimeMillis()
        val request = AgentCatalogRangeRequest(UUID.randomUUID().toString(), cursor, range.modelEpoch,
            range.revision, range.snapshotId, range.sessions.size, now)
        updateState { if (it.agentCatalogRange == range) it.copy(agentCatalogRangeRequest = request) else it }
        if (mutableState.value.agentCatalogRangeRequest != request) return
        catalogPageWanted = false
        val body = buildJsonObject {
            put("type", "agent.state.range.request"); put("protocolVersion", PROTOCOL_VERSION)
            put("requestId", request.requestId); put("scope", "host"); put("domain", "catalog")
            put("cursor", cursor); put("limit", 200)
        }
        if (!relay.sendDeviceMessage(body)) { failCatalogPage(request, "send_failed"); return }
        catalogPageJob?.cancel()
        catalogPageJob = scope.launch {
            delay(20_000)
            if (mutableState.value.agentCatalogRangeRequest != request || !catalogVisible) return@launch
            delay(5_000)
            if (mutableState.value.agentCatalogRangeRequest != request || !catalogVisible) return@launch
            if (!relay.sendDeviceMessage(body)) { failCatalogPage(request, "send_failed"); return@launch }
            delay(20_000)
            failCatalogPage(request, "timeout")
        }
    }

    private fun failCatalogPage(request: AgentCatalogRangeRequest, error: String) {
        updateState { if (it.agentCatalogRangeRequest != request) it else it.copy(agentCatalogRangeRequest = null,
            agentCatalogRange = it.agentCatalogRange?.copy(error = error)) }
    }

    /**
     * 读一页诊断记录（ADR-0032 模块 23）。目录回答「有多少、缺多少」，这里回答「最近发生了什么」。
     *
     * 页由 Host 从窗口里最旧一条开始给；`cursor` 只在继续读更早的页时带上。
     */
    fun refreshHostResources() {
        val current = mutableState.value
        if (!current.e2eReady || current.connection != RelayConnection.ONLINE || current.hostId.isNullOrBlank()) return
        val req = buildHostResourcesReadPayload(PROTOCOL_VERSION, connectionRequestId())
        updateState { it.copy(hostResourcesLoading = true) }
        if (!relay.sendDeviceMessage(req)) {
            updateState { it.copy(hostResourcesLoading = false) }
        }
    }

    private data class SharedWorkspaceThumbTask(val key: String, val path: String)
    private data class PendingSharedWorkspaceLocate(
        val reqId: String,
        val rawPath: String,
        val openPreviewIfFile: Boolean,
    )
    private data class CachedSharedWorkspaceResource(
        val bytes: ByteArray,
        val mimeType: String?,
    )
    private val sharedWorkspaceThumbLock = Any()
    private val sharedWorkspaceThumbActive = HashSet<String>()
    private val sharedWorkspaceThumbQueue = ArrayDeque<SharedWorkspaceThumbTask>()
    private val sharedWorkspaceThumbOrder = java.util.LinkedList<String>()
    private val sharedWorkspaceResourceCacheLock = Any()
    private val sharedWorkspaceResourceCache = LinkedHashMap<String, CachedSharedWorkspaceResource>(16, 0.75f, true)
    private var sharedWorkspaceResourceCacheBytes = 0L
    private val sharedWorkspaceResourcePending =
        java.util.concurrent.ConcurrentHashMap<String, Pair<String, (SharedWorkspaceResourceFetchResult) -> Unit>>()
    @Volatile private var sharedWorkspaceRootsReqId: String? = null
    @Volatile private var sharedWorkspaceReadReqId: String? = null
    @Volatile private var sharedWorkspaceMutateReqId: String? = null
    @Volatile private var sharedWorkspaceLocatePending: PendingSharedWorkspaceLocate? = null
    @Volatile private var sharedWorkspaceDependenciesReqId: String? = null

    private fun resetSharedWorkspacePending(clearActiveThumbs: Boolean) {
        sharedWorkspaceRootsReqId = null
        sharedWorkspaceReadReqId = null
        sharedWorkspaceMutateReqId = null
        sharedWorkspaceLocatePending = null
        sharedWorkspaceDependenciesReqId = null
        synchronized(sharedWorkspaceThumbLock) {
            sharedWorkspaceThumbQueue.clear()
            if (clearActiveThumbs) sharedWorkspaceThumbActive.clear()
        }
        val keys = sharedWorkspaceResourcePending.keys().toList()
        for (key in keys) {
            sharedWorkspaceResourcePending.remove(key)?.second?.invoke(SharedWorkspaceResourceFetchResult.Error(null))
        }
    }

    private fun putSharedWorkspaceResourceCache(key: String, bytes: ByteArray, mimeType: String?) {
        val maxTotalBytes = 16L * 1024L * 1024L
        if (bytes.size > 8 * 1024 * 1024) return
        val cachedPaths: Set<String>
        synchronized(sharedWorkspaceResourceCacheLock) {
            val prev = sharedWorkspaceResourceCache.remove(key)
            if (prev != null) sharedWorkspaceResourceCacheBytes -= prev.bytes.size.toLong()
            sharedWorkspaceResourceCache[key] = CachedSharedWorkspaceResource(bytes, mimeType)
            sharedWorkspaceResourceCacheBytes += bytes.size.toLong()
            while (sharedWorkspaceResourceCacheBytes > maxTotalBytes && sharedWorkspaceResourceCache.isNotEmpty()) {
                val iter = sharedWorkspaceResourceCache.entries.iterator()
                val oldest = iter.next()
                sharedWorkspaceResourceCacheBytes -= oldest.value.bytes.size.toLong()
                iter.remove()
            }
            cachedPaths = sharedWorkspaceResourceCache.keys
                .asSequence()
                .filter { '\u0000' !in it }
                .toSet()
        }
        if (mutableState.value.sharedWorkspaceCachedPaths != cachedPaths) {
            updateState { it.copy(sharedWorkspaceCachedPaths = cachedPaths) }
        }
    }

    fun refreshSharedWorkspaceRoots() {
        val current = mutableState.value
        if (!current.e2eReady || current.connection != RelayConnection.ONLINE || !current.supportsSharedWorkspace) return
        val reqId = connectionRequestId()
        val owner = generation
        sharedWorkspaceRootsReqId = reqId
        val req = buildSharedWorkspaceRootsReadPayload(PROTOCOL_VERSION, reqId)
        if (!relay.sendDeviceMessage(req)) {
            if (sharedWorkspaceRootsReqId == reqId) sharedWorkspaceRootsReqId = null
            return
        }
        scope.launch {
            delay(10_000L)
            if (owner != generation || sharedWorkspaceRootsReqId != reqId) return@launch
            sharedWorkspaceRootsReqId = null
        }
    }

    fun loadMoreSharedWorkspace() {
        val current = mutableState.value
        if (current.sharedWorkspaceLoading || current.sharedWorkspaceLoadingMore || !current.sharedWorkspaceTruncated) return
        val targetPath = current.sharedWorkspaceCurrentPath
        if (targetPath.isBlank()) return
        listSharedWorkspace(targetPath, current.sharedWorkspaceSearchQuery, current.sharedWorkspaceEntries.size, current.sharedWorkspaceSort)
    }

    fun setSharedWorkspaceSort(sort: String) {
        val nextSort = normalizeSharedWorkspaceSort(sort)
        val current = mutableState.value
        if (current.sharedWorkspaceSort == nextSort) return
        updateState { it.copy(sharedWorkspaceSort = nextSort) }
        if (current.sharedWorkspaceCurrentPath.isNotEmpty()) {
            listSharedWorkspace(current.sharedWorkspaceCurrentPath, current.sharedWorkspaceSearchQuery, 0, nextSort)
        }
    }

    fun toggleSharedWorkspaceSort() {
        val nextSort = if (mutableState.value.sharedWorkspaceSort == "modified") "name" else "modified"
        setSharedWorkspaceSort(nextSort)
    }

    fun listSharedWorkspace(
        path: String,
        query: String = "",
        offset: Int = 0,
        sort: String = mutableState.value.sharedWorkspaceSort,
    ) {
        val current = mutableState.value
        if (!current.e2eReady || current.connection != RelayConnection.ONLINE || !current.supportsSharedWorkspace) return
        val trimmedPath = path.trim()
        val trimmedQuery = query.trim()
        val safeOffset = offset.coerceAtLeast(0)
        val effectiveSort = normalizeSharedWorkspaceSort(sort)
        val reqId = connectionRequestId()
        val owner = generation
        val folderChanged = trimmedPath.isNotEmpty() && current.sharedWorkspaceCurrentPath != trimmedPath
        val sortChanged = effectiveSort != current.sharedWorkspaceSort
        val isAppend = safeOffset > 0 && !folderChanged && !sortChanged
        if (folderChanged) {
            synchronized(sharedWorkspaceThumbLock) { sharedWorkspaceThumbQueue.clear() }
        }
        val cacheKey = sharedWorkspaceDirCacheKey(trimmedPath, effectiveSort)
        val cached = if (!isAppend && trimmedQuery.isEmpty() && trimmedPath.isNotEmpty()) current.sharedWorkspaceDirectoryCache[cacheKey] else null
        val req = buildSharedWorkspaceListPayload(
            PROTOCOL_VERSION,
            reqId,
            trimmedPath,
            trimmedQuery,
            if (isAppend) safeOffset else 0,
            effectiveSort,
        )
        updateState { prev ->
            if (isAppend) {
                prev.copy(
                    sharedWorkspaceListReqId = reqId,
                    listedWorkspacePath = null,
                    sharedWorkspaceLoadingMore = true,
                    sharedWorkspaceError = null,
                    sharedWorkspaceSearchQuery = trimmedQuery,
                    sharedWorkspaceSort = effectiveSort,
                )
            } else {
                val nextEntries = when {
                    cached != null -> cached.entries
                    folderChanged -> emptyList()
                    else -> prev.sharedWorkspaceEntries
                }
                val nextTruncated = when {
                    cached != null -> cached.truncated
                    folderChanged || trimmedQuery.isNotEmpty() -> false
                    else -> prev.sharedWorkspaceTruncated
                }
                val nextTotal = when {
                    cached != null -> cached.totalEntries
                    folderChanged || trimmedQuery.isNotEmpty() -> null
                    else -> prev.sharedWorkspaceTotalEntries
                }
                val nextParent = when {
                    cached != null -> cached.parentPath
                    folderChanged -> null
                    else -> prev.sharedWorkspaceParentPath
                }
                prev.copy(
                    sharedWorkspaceListReqId = reqId,
                    sharedWorkspaceLoading = true,
                    sharedWorkspaceLoadingMore = false,
                    sharedWorkspaceError = null,
                    listedWorkspacePath = null,
                    sharedWorkspaceCurrentPath = if (trimmedPath.isNotEmpty()) trimmedPath else prev.sharedWorkspaceCurrentPath,
                    sharedWorkspaceParentPath = nextParent,
                    sharedWorkspaceSearchQuery = trimmedQuery,
                    sharedWorkspaceSort = effectiveSort,
                    sharedWorkspaceEntries = nextEntries,
                    sharedWorkspaceTruncated = nextTruncated,
                    sharedWorkspaceTotalEntries = nextTotal,
                )
            }
        }
        if (!relay.sendDeviceMessage(req)) {
            updateState { it.expireSharedWorkspaceList(reqId) }
            return
        }
        scope.launch {
            delay(10_000L)
            if (owner == generation && mutableState.value.sharedWorkspaceListReqId == reqId) {
                updateState { it.expireSharedWorkspaceList(reqId) }
            }
        }
    }

    fun readSharedWorkspaceFile(path: String) {
        val current = mutableState.value
        if (!current.e2eReady || current.connection != RelayConnection.ONLINE || !current.supportsSharedWorkspace) return
        val reqId = connectionRequestId()
        val owner = generation
        sharedWorkspaceReadReqId = reqId
        if (current.sharedWorkspaceDependenciesPath != path) {
            sharedWorkspaceDependenciesReqId = null
        }
        val req = buildSharedWorkspaceReadFilePayload(
            PROTOCOL_VERSION,
            reqId,
            path,
            maxBytes = 1536 * 1024,
        )
        updateState { prev ->
            val clearDeps = prev.sharedWorkspaceDependenciesPath != path
            prev.copy(
                sharedWorkspacePreviewLoading = true,
                sharedWorkspaceError = null,
                sharedWorkspaceDependencies = if (clearDeps) emptyList() else prev.sharedWorkspaceDependencies,
                sharedWorkspaceDependenciesPath = if (clearDeps) null else prev.sharedWorkspaceDependenciesPath,
                sharedWorkspaceDependenciesLoading = if (clearDeps) false else prev.sharedWorkspaceDependenciesLoading,
                sharedWorkspaceDependenciesTotalBytes = if (clearDeps) 0L else prev.sharedWorkspaceDependenciesTotalBytes,
            )
        }
        if (!relay.sendDeviceMessage(req)) {
            if (sharedWorkspaceReadReqId == reqId) sharedWorkspaceReadReqId = null
            updateState { it.copy(sharedWorkspacePreviewLoading = false, sharedWorkspaceError = L10n.tr("请求响应较慢，点击重试")) }
            return
        }
        scope.launch {
            delay(10_000L)
            if (owner != generation || sharedWorkspaceReadReqId != reqId) return@launch
            sharedWorkspaceReadReqId = null
            updateState { st ->
                st.copy(
                    sharedWorkspacePreviewLoading = false,
                    sharedWorkspaceError = if (st.sharedWorkspacePreviewFile == null) L10n.tr("请求响应较慢，点击重试") else st.sharedWorkspaceError,
                )
            }
        }
    }

    fun fetchSharedWorkspaceResource(
        path: String,
        maxBytes: Int = 1536 * 1024,
        thumbnailMaxPx: Int? = null,
        onResult: (SharedWorkspaceResourceFetchResult) -> Unit,
    ) {
        val trimmed = path.trim()
        if (trimmed.isEmpty()) {
            onResult(SharedWorkspaceResourceFetchResult.Error(null))
            return
        }
        val cacheKey = if (thumbnailMaxPx != null) "$trimmed\u0000t:$thumbnailMaxPx" else trimmed
        val cached = synchronized(sharedWorkspaceResourceCacheLock) { sharedWorkspaceResourceCache[cacheKey] }
        if (cached != null) {
            onResult(SharedWorkspaceResourceFetchResult.Loaded(cached.bytes, cached.mimeType))
            return
        }

        val current = mutableState.value
        val completedDownload = current.downloads.values.firstOrNull { dl ->
            dl.status == "completed" &&
                dl.sourcePath == trimmed &&
                !dl.savedLocation.isNullOrBlank() &&
                (dl.hostId == null || current.hostId == null || dl.hostId == current.hostId)
        }
        val savedLocation = completedDownload?.savedLocation
        if (!savedLocation.isNullOrBlank()) {
            scope.launch(Dispatchers.IO) {
                val bytes = readSavedLocationBytes(application, savedLocation)
                if (bytes != null) {
                    val mime = completedDownload.artifact?.mimeType?.takeIf { it.isNotBlank() }
                        ?: guessSharedWorkspaceMimeType(trimmed)
                    if (bytes.size <= 4 * 1024 * 1024) {
                        putSharedWorkspaceResourceCache(cacheKey, bytes, mime)
                    }
                    onResult(SharedWorkspaceResourceFetchResult.Loaded(bytes, mime))
                } else {
                    sendSharedWorkspaceResourceWireFetch(trimmed, cacheKey, maxBytes, thumbnailMaxPx, onResult)
                }
            }
            return
        }

        sendSharedWorkspaceResourceWireFetch(trimmed, cacheKey, maxBytes, thumbnailMaxPx, onResult)
    }

    private fun sendSharedWorkspaceResourceWireFetch(
        trimmedPath: String,
        cacheKey: String,
        maxBytes: Int,
        thumbnailMaxPx: Int?,
        onResult: (SharedWorkspaceResourceFetchResult) -> Unit,
    ) {
        val current = mutableState.value
        if (!current.e2eReady || current.connection != RelayConnection.ONLINE || !current.supportsSharedWorkspace) {
            onResult(SharedWorkspaceResourceFetchResult.Error(null))
            return
        }
        val reqId = "sw-res-${connectionRequestId()}"
        val owner = generation
        sharedWorkspaceResourcePending[reqId] = cacheKey to onResult
        val req = buildSharedWorkspaceReadFilePayload(
            PROTOCOL_VERSION,
            reqId,
            trimmedPath,
            maxBytes = maxBytes,
            thumbnailMaxPx = thumbnailMaxPx,
        )
        if (!relay.sendDeviceMessage(req)) {
            sharedWorkspaceResourcePending.remove(reqId)?.second?.invoke(SharedWorkspaceResourceFetchResult.Error(null))
            return
        }
        scope.launch {
            delay(15_000L)
            if (owner != generation) return@launch
            sharedWorkspaceResourcePending.remove(reqId)?.second?.invoke(
                SharedWorkspaceResourceFetchResult.Error(L10n.tr("请求响应较慢，点击重试")),
            )
        }
    }

    fun scanSharedWorkspaceDependencies(path: String) {
        val current = mutableState.value
        val trimmed = path.trim()
        if (trimmed.isEmpty() || !current.e2eReady || current.connection != RelayConnection.ONLINE || !current.supportsSharedWorkspace) return
        val reqId = connectionRequestId()
        val owner = generation
        sharedWorkspaceDependenciesReqId = reqId
        val req = buildSharedWorkspaceDependenciesPayload(PROTOCOL_VERSION, reqId, trimmed)
        updateState { prev ->
            val samePath = prev.sharedWorkspaceDependenciesPath == trimmed
            prev.copy(
                sharedWorkspaceDependenciesPath = trimmed,
                sharedWorkspaceDependenciesLoading = true,
                sharedWorkspaceDependencies = if (samePath) prev.sharedWorkspaceDependencies else emptyList(),
                sharedWorkspaceDependenciesTotalBytes = if (samePath) prev.sharedWorkspaceDependenciesTotalBytes else 0L,
            )
        }
        if (!relay.sendDeviceMessage(req)) {
            if (sharedWorkspaceDependenciesReqId == reqId) sharedWorkspaceDependenciesReqId = null
            updateState { it.copy(sharedWorkspaceDependenciesLoading = false) }
            return
        }
        scope.launch {
            delay(10_000L)
            if (owner != generation || sharedWorkspaceDependenciesReqId != reqId) return@launch
            sharedWorkspaceDependenciesReqId = null
            updateState { it.copy(sharedWorkspaceDependenciesLoading = false) }
        }
    }

    fun requestSharedWorkspaceThumbnail(entry: SharedWorkspaceEntryUi) {
        if (entry.isDirectory || entry.previewKind != "image") return
        if (entry.sizeBytes <= 0L || entry.sizeBytes > 16L * 1024L * 1024L) return
        val current = mutableState.value
        if (!current.e2eReady || current.connection != RelayConnection.ONLINE || !current.supportsSharedWorkspace) return
        val thumbKey = sharedWorkspaceThumbnailKey(entry.path, entry.modifiedAtMs)
        if (current.sharedWorkspaceThumbnails.containsKey(thumbKey)) return
        synchronized(sharedWorkspaceThumbLock) {
            if (sharedWorkspaceThumbActive.contains(thumbKey)) return
            sharedWorkspaceThumbQueue.removeAll { it.key == thumbKey }
            sharedWorkspaceThumbQueue.addFirst(SharedWorkspaceThumbTask(thumbKey, entry.path))
            while (sharedWorkspaceThumbQueue.size > 24) {
                sharedWorkspaceThumbQueue.removeLast()
            }
        }
        pumpSharedWorkspaceThumbnails()
    }

    private fun pumpSharedWorkspaceThumbnails() {
        val current = mutableState.value
        if (!current.e2eReady || current.connection != RelayConnection.ONLINE || !current.supportsSharedWorkspace) return
        while (true) {
            val nextTask: SharedWorkspaceThumbTask = synchronized(sharedWorkspaceThumbLock) {
                if (sharedWorkspaceThumbActive.size >= 2) return
                var candidate: SharedWorkspaceThumbTask? = null
                while (sharedWorkspaceThumbQueue.isNotEmpty()) {
                    val popped = sharedWorkspaceThumbQueue.removeFirst()
                    if (!mutableState.value.sharedWorkspaceThumbnails.containsKey(popped.key) &&
                        !sharedWorkspaceThumbActive.contains(popped.key)
                    ) {
                        candidate = popped
                        break
                    }
                }
                val chosen = candidate ?: return
                sharedWorkspaceThumbActive.add(chosen.key)
                chosen
            }
            val req = buildSharedWorkspaceReadFilePayload(
                PROTOCOL_VERSION,
                "sw-thumb:${nextTask.key}",
                nextTask.path,
                maxBytes = 1536 * 1024,
                thumbnailMaxPx = 220,
            )
            val owner = generation
            if (!relay.sendDeviceMessage(req)) {
                synchronized(sharedWorkspaceThumbLock) { sharedWorkspaceThumbActive.remove(nextTask.key) }
                return
            }
            scope.launch {
                delay(10_000L)
                if (owner != generation) return@launch
                val released = synchronized(sharedWorkspaceThumbLock) { sharedWorkspaceThumbActive.remove(nextTask.key) }
                if (released) pumpSharedWorkspaceThumbnails()
            }
        }
    }

    fun writeSharedWorkspaceFile(directoryPath: String, fileName: String, bytes: ByteArray, overwrite: Boolean = true) {
        val current = mutableState.value
        if (!current.e2eReady || current.connection != RelayConnection.ONLINE || !current.supportsSharedWorkspace) return
        if (bytes.size > 8 * 1024 * 1024) {
            updateState { it.copy(sharedWorkspaceError = L10n.tr("上传文件失败")) }
            return
        }
        val asUtf8 = if (isTextLikeSharedFileName(fileName) && !bytes.contains(0.toByte())) {
            runCatching { String(bytes, Charsets.UTF_8) }.getOrNull()
        } else null
        val encoding = if (asUtf8 != null) "utf8" else "base64"
        val content = asUtf8 ?: android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)
        val reqId = connectionRequestId()
        val owner = generation
        sharedWorkspaceMutateReqId = reqId
        val req = buildSharedWorkspaceWriteFilePayload(
            PROTOCOL_VERSION,
            reqId,
            directoryPath,
            fileName,
            encoding,
            content,
            overwrite,
        )
        updateState { it.copy(sharedWorkspaceMutating = true, sharedWorkspaceError = null) }
        if (!relay.sendDeviceMessage(req)) {
            if (sharedWorkspaceMutateReqId == reqId) sharedWorkspaceMutateReqId = null
            updateState { it.copy(sharedWorkspaceMutating = false, sharedWorkspaceError = L10n.tr("请求响应较慢，点击重试")) }
            return
        }
        scope.launch {
            delay(10_000L)
            if (owner != generation || sharedWorkspaceMutateReqId != reqId) return@launch
            sharedWorkspaceMutateReqId = null
            updateState { it.copy(sharedWorkspaceMutating = false, sharedWorkspaceError = L10n.tr("请求响应较慢，点击重试")) }
        }
    }

    fun renameSharedWorkspaceEntry(path: String, newName: String) {
        val current = mutableState.value
        if (!current.e2eReady || current.connection != RelayConnection.ONLINE || !current.supportsSharedWorkspace) return
        val reqId = connectionRequestId()
        val owner = generation
        sharedWorkspaceMutateReqId = reqId
        val req = buildSharedWorkspaceRenamePayload(PROTOCOL_VERSION, reqId, path, newName)
        updateState { it.copy(sharedWorkspaceMutating = true, sharedWorkspaceError = null) }
        if (!relay.sendDeviceMessage(req)) {
            if (sharedWorkspaceMutateReqId == reqId) sharedWorkspaceMutateReqId = null
            updateState { it.copy(sharedWorkspaceMutating = false, sharedWorkspaceError = L10n.tr("请求响应较慢，点击重试")) }
            return
        }
        scope.launch {
            delay(10_000L)
            if (owner != generation || sharedWorkspaceMutateReqId != reqId) return@launch
            sharedWorkspaceMutateReqId = null
            updateState { it.copy(sharedWorkspaceMutating = false, sharedWorkspaceError = L10n.tr("请求响应较慢，点击重试")) }
        }
    }

    fun clearSharedWorkspaceHighlight() {
        updateState { it.copy(sharedWorkspaceHighlightedPath = null) }
    }

    fun clearSharedWorkspaceLocateNotice() {
        updateState { it.copy(sharedWorkspaceLocateNotice = null) }
    }

    fun locateInSharedWorkspace(
        hostPath: String,
        cwd: String? = null,
        openPreviewIfFile: Boolean = true,
    ): Boolean {
        val current = mutableState.value
        if (!current.supportsSharedWorkspace) return false
        val trimmed = hostPath.trim()
        if (trimmed.isEmpty()) return false
        if (!current.e2eReady || current.connection != RelayConnection.ONLINE) {
            updateState { it.copy(sharedWorkspaceError = L10n.tr("无法定位目标路径")) }
            return false
        }
        val reqId = connectionRequestId()
        val owner = generation
        sharedWorkspaceLocatePending = PendingSharedWorkspaceLocate(reqId, trimmed, openPreviewIfFile)
        sharedWorkspaceDependenciesReqId = null
        val req = buildSharedWorkspaceLocatePayload(
            PROTOCOL_VERSION,
            reqId,
            trimmed,
            cwd?.trim()?.takeIf { it.isNotEmpty() },
            current.sharedWorkspaceSort,
        )
        updateState {
            it.copy(
                sharedWorkspaceLoading = true,
                sharedWorkspaceLoadingMore = false,
                sharedWorkspaceError = null,
                sharedWorkspaceLocateNotice = null,
                sharedWorkspacePreviewFile = null,
                sharedWorkspacePreviewLoading = openPreviewIfFile,
                sharedWorkspaceDependencies = emptyList(),
                sharedWorkspaceDependenciesPath = null,
                sharedWorkspaceDependenciesLoading = false,
                sharedWorkspaceDependenciesTotalBytes = 0L,
            )
        }
        if (!relay.sendDeviceMessage(req)) {
            if (sharedWorkspaceLocatePending?.reqId == reqId) sharedWorkspaceLocatePending = null
            updateState {
                it.copy(
                    sharedWorkspaceLoading = false,
                    sharedWorkspacePreviewLoading = false,
                    sharedWorkspaceError = L10n.tr("无法定位目标路径"),
                )
            }
            return false
        }
        scope.launch {
            delay(10_000L)
            if (owner != generation || sharedWorkspaceLocatePending?.reqId != reqId) return@launch
            sharedWorkspaceLocatePending = null
            // Graceful fallback when talking to an older Host without host.shared_workspace.locate.
            if (messageFileReferenceId(trimmed) == null && isLegacyDownloadableFilePath(trimmed)) {
                val parentDir = sharedWorkspaceParentDirectory(trimmed)
                if (parentDir.isNotEmpty()) {
                    updateState {
                        it.copy(
                            sharedWorkspaceHighlightedPath = trimmed,
                            sharedWorkspacePreviewLoading = false,
                        )
                    }
                    listSharedWorkspace(parentDir)
                    return@launch
                }
            }
            updateState {
                it.copy(
                    sharedWorkspaceLoading = false,
                    sharedWorkspacePreviewLoading = false,
                    sharedWorkspaceError = L10n.tr("无法定位目标路径"),
                )
            }
        }
        return true
    }

    fun clearSharedWorkspacePreview() {
        sharedWorkspaceReadReqId = null
        sharedWorkspaceDependenciesReqId = null
        updateState {
            it.copy(
                sharedWorkspacePreviewFile = null,
                sharedWorkspacePreviewLoading = false,
                sharedWorkspaceDependencies = emptyList(),
                sharedWorkspaceDependenciesPath = null,
                sharedWorkspaceDependenciesLoading = false,
                sharedWorkspaceDependenciesTotalBytes = 0L,
            )
        }
    }

    fun runHostResourceAction(action: JsonObject) {
        val current = mutableState.value
        if (!current.e2eReady || current.connection != RelayConnection.ONLINE || current.hostId.isNullOrBlank()) return
        val req = buildHostResourcesActionPayload(PROTOCOL_VERSION, action, connectionRequestId())
        updateState { it.copy(hostResourceActionBusy = true, hostResourceError = null) }
        if (!relay.sendDeviceMessage(req)) {
            updateState { it.copy(hostResourceActionBusy = false, hostResourceError = L10n.tr("操作未完成，请稍后重试")) }
        }
    }

    @Volatile private var selectedBotId: String = "default"
    fun clearHostResourceError() { updateState { it.copy(hostResourceError = null) } }
    fun refreshHostBot(botId: String? = null) {
        val c = mutableState.value
        val target = botId?.takeIf { it.isNotBlank() } ?: selectedBotId
        if (!c.e2eReady || !c.supportsHostBot) return
        if (c.botSnapshot != null || target != selectedBotId) {
            relay.sendDeviceMessage(buildHostBotReadPayload(PROTOCOL_VERSION, connectionRequestId(), target))
            return
        }
        val id = "host-bot:read:" + java.util.UUID.randomUUID()
        var send = false
        updateState { current ->
            send = current.e2eReady && current.supportsHostBot && current.botSnapshot == null &&
                target == selectedBotId && botRequests.beginInitialRead(id)
            if (send) current.copy(botError = null) else current
        }
        if (!send) return
        if (!relay.sendDeviceMessage(buildHostBotReadPayload(PROTOCOL_VERSION, id, target))) {
            updateState { botRequests.failInitialRead(it, id, L10n.tr("唤醒 Bot 请求未发送，请重试")) }
            return
        }
        scope.launch {
            delay(20_000)
            updateState { botRequests.failInitialRead(it, id, L10n.tr("唤醒 Bot 超时，请重试")) }
        }
    }
    fun selectHostBot(botId: String) {
        val target = botId.trim().ifEmpty { "default" }
        var targetRtId: String? = null
        var shouldSelectTarget = false
        var shouldClearSelection = false
        updateState { cur ->
            val prevSelectedRt = cur.selectedRuntimeId
            val viewingAnyBot = isSelectedAnyBotMainRuntime(prevSelectedRt, cur.botSnapshot?.runtimeId, cur.runtimes, cur.botSnapshot)
            val projected = botRequests.select(if (target == selectedBotId) cur else cur.clearConnectorTest(), target)
            selectedBotId = target
            targetRtId = projected.targetRuntimeId
            shouldSelectTarget = targetRtId != null && (prevSelectedRt == null || viewingAnyBot) && prevSelectedRt != targetRtId
            shouldClearSelection = targetRtId == null && prevSelectedRt != null && viewingAnyBot
            val baseNext = projected.nextState
            when {
                shouldSelectTarget -> {
                    val cleaned = if (baseNext.selectedRuntimeId != targetRtId) {
                        baseNext.clearInteractionOutcome(baseNext.selectedRuntimeId)
                    } else baseNext
                    cleaned.copy(
                        selectedRuntimeId = targetRtId,
                        selectedOfflineSessionId = null,
                    )
                }
                shouldClearSelection -> baseNext.clearInteractionOutcome(baseNext.selectedRuntimeId).copy(
                    selectedRuntimeId = null,
                    selectedOfflineSessionId = null,
                )
                else -> baseNext
            }
        }
        targetRtId?.let { refreshAgentModel(it) }
        if (shouldSelectTarget && targetRtId != null) {
            browserPreview.close()
            selectRuntime(targetRtId)
        } else if (shouldClearSelection) {
            browserPreview.close()
            selectRuntime(null)
        }
        refreshHostBot(target)
    }
    fun createHostBot(name: String? = null, templateId: String? = null, soul: String? = null, avatarColor: String? = null, avatarId: String? = null, projectDirs: List<String>? = null, engineKind: String? = null) {
        val c = mutableState.value
        if (!c.e2eReady || !c.supportsHostBot) return
        val reqId = "host-bot:${connectionRequestId()}"
        updateState { botRequests.begin(it, reqId) }
        if (!relay.sendDeviceMessage(buildHostBotCreatePayload(PROTOCOL_VERSION, reqId, name, templateId, soul, avatarColor, avatarId, projectDirs, engineKind))) {
            updateState { botRequests.finish(it, reqId) }
        }
    }
    fun deleteHostBot(botId: String) {
        val c = mutableState.value
        if (!c.e2eReady || !c.supportsHostBot || botId.isBlank()) return
        val reqId = "host-bot:${connectionRequestId()}"
        updateState {
            if (selectedBotId == botId) selectedBotId = "default"
            botRequests.begin(it, reqId)
        }
        if (!relay.sendDeviceMessage(buildHostBotDeletePayload(PROTOCOL_VERSION, reqId, botId))) {
            updateState { botRequests.finish(it, reqId) }
        }
    }
    internal val openingBotId get() = selectedBotId
    internal fun openingDraft(botId: String) = draftStore.opening(device, botId)
    internal fun saveOpeningDraft(botId: String, text: String) = synchronized(stateWriterLock) {
        if (botId == selectedBotId) draftStore.saveOpening(device, botId, text)
    }

    internal fun adoptOpeningDraft(runtimeId: String, sessionId: String?): String? = synchronized(stateWriterLock) {
        val c = mutableState.value
        if (c.botBusy || c.botSnapshot?.botId != selectedBotId || !c.ownsBotComposer(runtimeId, sessionId)) return null
        draftStore.adoptOpening(device, selectedBotId, c.runtimes.getValue(runtimeId))
    }

    fun openHostBot(prompt: String? = null, botId: String = selectedBotId, draft: String? = null) {
        val reqId = "$BOT_OPEN_PREFIX${connectionRequestId()}"
        val owner = generation
        var started = false
        updateState { c ->
            if (!c.e2eReady || !c.supportsHostBot || c.botBusy || botId != selectedBotId) return@updateState c
            started = true
            botRequests.begin(c, reqId, BotOpening(reqId, botId, draft))
        }
        if (!started) return
        if (!relay.sendDeviceMessage(buildHostBotOpenPayload(PROTOCOL_VERSION, reqId, prompt, botId))) {
            updateState { botRequests.finish(it, reqId, L10n.tr("唤醒 Bot 请求未发送，请重试")) }
            return
        }
        scope.launch {
            delay(35_000L)
            if (owner == generation) updateState { botRequests.finish(it, reqId, L10n.tr("唤醒 Bot 超时，请重试")) }
        }
    }
    fun configureHostBot(rev: Int, soul: String? = null, mem: String? = null, allowApprovalDelegation: Boolean? = null, autoTidyUp: Boolean? = null, lookAroundEnabled: Boolean? = null, lookAroundIntervalMinutes: Int? = null, modelId: String? = null, thinkingLevel: String? = null, avatarId: String? = null, projectDirs: List<String>? = null, codexWorkerPermissions: Map<String, String>? = null, decisionMode: String? = null, memoryTopics: List<HostBotMemoryTopicPatch>? = null, engineKind: String? = null, dispatchPool: BotDispatchPoolConfigUi? = null) {
        val c = mutableState.value
        if (!c.e2eReady || !c.supportsHostBot) return
        val reqId = "host-bot:${connectionRequestId()}"
        val owner = generation
        updateState { botRequests.begin(it, reqId) }
        if (!relay.sendDeviceMessage(buildHostBotConfigurePayload(PROTOCOL_VERSION, rev, reqId, soul, mem, allowApprovalDelegation, autoTidyUp, lookAroundEnabled, lookAroundIntervalMinutes, modelId, thinkingLevel, avatarId, projectDirs, selectedBotId, codexWorkerPermissions, decisionMode, memoryTopics, engineKind, dispatchPool))) {
            updateState { botRequests.finish(it, reqId) }
            return
        }
        scope.launch {
            delay(20_000L)
            if (owner == generation) updateState { botRequests.finish(it, reqId) }
        }
    }
    fun addBotFolder(save: BotFolderSave): Boolean {
        val owner = generation
        var payload: JsonObject? = null
        updateState { state ->
            payload = state.botFolderPayload(save, selectedBotId)
            if (payload == null) state else state.copy(botFolderSave = save)
        }
        val message = payload ?: return false
        if (owner != generation || !relay.sendDeviceMessage(message)) {
            updateState { it.finishBotFolderSave(save.id, selectedBotId) }
            return true
        }
        scope.launch {
            delay(20_000L)
            if (owner != generation || mutableState.value.botFolderSave != save) return@launch
            updateState { it.finishBotFolderSave(save.id, selectedBotId, error = L10n.tr("未收到保存确认，请刷新后核对负责目录")) }
            if (selectedBotId == save.target.botId) refreshHostBot(save.target.botId)
        }
        return true
    }

    fun resetHostBotSession() {
        val c = mutableState.value
        if (!c.e2eReady || !c.supportsHostBot) return
        val reqId = "host-bot:${connectionRequestId()}"
        val owner = generation
        updateState { botRequests.begin(it, reqId) }
        if (!relay.sendDeviceMessage(buildHostBotResetPayload(PROTOCOL_VERSION, reqId, selectedBotId))) {
            updateState { botRequests.finish(it, reqId) }
            return
        }
        scope.launch {
            delay(20_000L)
            if (owner == generation) updateState { botRequests.finish(it, reqId) }
        }
    }
    fun dismissHostBotItem(itemId: String? = null, clearCompleted: Boolean? = null) {
        val c = mutableState.value
        if (c.e2eReady && c.supportsHostBot) {
            relay.sendDeviceMessage(buildHostBotDismissPayload(PROTOCOL_VERSION, connectionRequestId(), itemId, clearCompleted, selectedBotId))
        }
    }
    fun watchHostBotSession(runtimeId: String, watch: Boolean) {
        val c = mutableState.value
        if (c.e2eReady && c.supportsHostBot && runtimeId.isNotBlank()) {
            relay.sendDeviceMessage(buildHostBotWatchPayload(PROTOCOL_VERSION, connectionRequestId(), runtimeId, watch, selectedBotId))
        }
    }
    fun respondHostBotAction(itemId: String, actionRequestId: String, decision: String, optionId: String? = null, note: String? = null) {
        val c = mutableState.value
        if (c.e2eReady && c.supportsHostBot && itemId.isNotBlank() && actionRequestId.isNotBlank()) {
            relay.sendDeviceMessage(buildHostBotRespondPayload(PROTOCOL_VERSION, connectionRequestId(), itemId, actionRequestId, decision, optionId, note, selectedBotId))
        }
    }
    fun respondHostBotDecision(decisionId: String, action: String, optionIds: List<String>? = null, note: String? = null) {
        val c = mutableState.value
        if (c.e2eReady && c.supportsHostBot && decisionId.isNotBlank()) {
            relay.sendDeviceMessage(
                buildHostBotDecisionRespondPayload(
                    v = PROTOCOL_VERSION,
                    reqId = "bot-dec-${connectionRequestId()}",
                    decisionId = decisionId,
                    action = action,
                    optionIds = optionIds,
                    note = note,
                    botId = selectedBotId,
                ),
            )
        }
    }
    fun closeWorkbenchCards(request: WorkbenchCloseRequest): Boolean {
        val owner = generation
        val id = request.requestId
        var accepted = false
        updateState { state ->
            // Recheck the exact batch under the state writer lock, after any confirmation.
            accepted = state.canCloseWorkbenchCards(request, selectedBotId)
            if (accepted) state.copy(pendingWorkbenchCloses = state.pendingWorkbenchCloses + (id to request))
            else state.workbenchCloseFailed(id)
        }
        if (!accepted) return false
        val payload = buildHostBotControlPayload(PROTOCOL_VERSION, id, "close_workbench_cards",
            botId = request.botId, targets = request.targets)
        if (owner != generation || !relay.sendDeviceMessage(payload)) {
            updateState { it.finishWorkbenchClose(id, selectedBotId) }
            return false
        }
        scope.launch {
            delay(20_000L)
            if (id !in mutableState.value.pendingWorkbenchCloses) return@launch
            updateState { it.finishWorkbenchClose(id, selectedBotId) }
            if (selectedBotId == request.botId) refreshHostBot(request.botId)
        }
        return true
    }

    fun controlHostBot(
        action: String,
        itemId: String? = null,
        groupId: String? = null,
        nodeId: String? = null,
        memoryEntry: String? = null,
        force: Boolean? = null,
        agentKind: String? = null,
    ) {
        val c = mutableState.value
        if (c.e2eReady && c.supportsHostBot && action.isNotBlank()) {
            val reqId = if (action == "refresh_dispatch_pool") {
                "$BOT_POOL_REFRESH_PREFIX${connectionRequestId()}"
            } else {
                connectionRequestId()
            }
            relay.sendDeviceMessage(
                buildHostBotControlPayload(
                    PROTOCOL_VERSION,
                    reqId,
                    action,
                    itemId,
                    groupId,
                    nodeId,
                    memoryEntry,
                    force,
                    selectedBotId,
                    agentKind,
                ),
            )
        }
    }

    fun upsertBotConnector(
        expectedRevision: Int,
        config: JsonObject,
        connectorId: String? = null,
        label: String? = null,
        enabled: Boolean? = null,
        access: BotConnectorAccessPolicyUi? = null,
        secrets: Map<String, String?>? = null,
        rotateSigningSecret: Boolean = false,
    ): BotConnectorSave? {
        val c = mutableState.value
        if (!c.e2eReady || !c.supportsHostBotConnectors || c.botBusy) return null
        val reqId = "host-bot:conn-upsert:${connectionRequestId()}"
        val save = BotConnectorSave(reqId)
        updateState { botRequests.beginConnectorSave(it, save) }
        val sent = relay.sendDeviceMessage(
            buildHostBotConnectorUpsertPayload(
                PROTOCOL_VERSION, reqId, expectedRevision, config,
                connectorId, label, enabled, access, secrets, rotateSigningSecret, selectedBotId,
            ),
        )
        if (!sent) updateState { botRequests.finish(it, reqId, L10n.tr("发送渠道配置失败")) }
        else scope.launch {
            delay(25_000)
            updateState { botRequests.finish(it, reqId, L10n.tr("操作未完成，请稍后重试")) }
        }
        return save
    }

    fun removeBotConnector(expectedRevision: Int, connectorId: String) {
        val c = mutableState.value
        if (!c.e2eReady || !c.supportsHostBotConnectors || connectorId.isBlank()) return
        val reqId = "host-bot:${connectionRequestId()}"
        updateState { botRequests.begin(it, reqId) }
        val sent = relay.sendDeviceMessage(
            buildHostBotConnectorRemovePayload(PROTOCOL_VERSION, reqId, expectedRevision, connectorId, selectedBotId),
        )
        if (!sent) updateState { botRequests.finish(it, reqId, L10n.tr("删除渠道失败")) }
    }

    fun testBotConnector(
        connectorId: String? = null,
        config: JsonObject? = null,
        secrets: Map<String, String?>? = null,
    ) {
        val c = mutableState.value
        if (!c.e2eReady || !c.supportsHostBotConnectors) return
        val reqId = "$BOT_CONNECTOR_TEST_PREFIX${connectionRequestId()}"
        updateState { it.copy(connectorTestRequestId = reqId, connectorTestResult = null) }
        val sent = relay.sendDeviceMessage(
            buildHostBotConnectorTestPayload(PROTOCOL_VERSION, reqId, connectorId, config, secrets, selectedBotId),
        )
        if (!sent) {
            updateState { it.failConnectorTest(reqId, L10n.tr("无法发送测试请求")) }
        } else scope.launch {
            delay(25_000)
            if (mutableState.value.connectorTestRequestId != reqId) return@launch
            updateState { it.failConnectorTest(reqId, L10n.tr("连接测试超时，请稍后重试")) }
        }
    }

    fun clearConnectorTestResult() {
        updateState { it.clearConnectorTest() }
    }

    fun dismissGeneratedWebhookSecret() {
        updateState { it.copy(generatedWebhookSecret = null) }
    }

    fun upsertBotSchedule(draft: BotScheduleUpsertDraft, botId: String? = null) {
        val c = mutableState.value
        if (!c.e2eReady || !c.supportsHostBot || !c.supportsHostBotSchedules || draft.name.isBlank()) return
        val target = botId?.trim()?.takeIf { it.isNotEmpty() } ?: selectedBotId
        relay.sendDeviceMessage(
            buildBotScheduleControlPayload(
                v = PROTOCOL_VERSION,
                reqId = "$BOT_SCHEDULE_REQUEST_PREFIX${connectionRequestId()}",
                action = "upsert_schedule",
                botId = target,
                schedule = draft,
            ),
        )
    }

    fun toggleBotSchedule(scheduleId: String, enabled: Boolean, botId: String? = null) {
        val c = mutableState.value
        if (!c.e2eReady || !c.supportsHostBot || !c.supportsHostBotSchedules || scheduleId.isBlank()) return
        val target = botId?.trim()?.takeIf { it.isNotEmpty() } ?: selectedBotId
        relay.sendDeviceMessage(
            buildBotScheduleControlPayload(
                v = PROTOCOL_VERSION,
                reqId = "$BOT_SCHEDULE_REQUEST_PREFIX${connectionRequestId()}",
                action = "toggle_schedule",
                botId = target,
                scheduleId = scheduleId.trim(),
                enabled = enabled,
            ),
        )
    }

    fun deleteBotSchedule(scheduleId: String, botId: String? = null) {
        val c = mutableState.value
        if (!c.e2eReady || !c.supportsHostBot || !c.supportsHostBotSchedules || scheduleId.isBlank()) return
        val target = botId?.trim()?.takeIf { it.isNotEmpty() } ?: selectedBotId
        relay.sendDeviceMessage(
            buildBotScheduleControlPayload(
                v = PROTOCOL_VERSION,
                reqId = "$BOT_SCHEDULE_REQUEST_PREFIX${connectionRequestId()}",
                action = "delete_schedule",
                botId = target,
                scheduleId = scheduleId.trim(),
            ),
        )
    }

    fun runBotScheduleNow(scheduleId: String, botId: String? = null) {
        val c = mutableState.value
        if (!c.e2eReady || !c.supportsHostBot || !c.supportsHostBotSchedules || scheduleId.isBlank()) return
        val target = botId?.trim()?.takeIf { it.isNotEmpty() } ?: selectedBotId
        relay.sendDeviceMessage(
            buildBotScheduleControlPayload(
                v = PROTOCOL_VERSION,
                reqId = "$BOT_SCHEDULE_REQUEST_PREFIX${connectionRequestId()}",
                action = "run_schedule_now",
                botId = target,
                scheduleId = scheduleId.trim(),
            ),
        )
    }

    fun refreshDiagnostics(cursor: String? = null) {
        val current = mutableState.value
        if (current.connection != RelayConnection.ONLINE || current.hostId.isNullOrBlank()) return
        val requestId = UUID.randomUUID().toString()
        updateState { it.copy(diagnosticRequest = DiagnosticRequestView(requestId, System.currentTimeMillis())) }
        val sent = relay.sendDeviceMessage(buildJsonObject {
            put("type", "diagnostics.request")
            put("protocolVersion", PROTOCOL_VERSION)
            put("requestId", requestId)
            // 游标朝更新的方向走，第一页是**最旧**的一批：取满一页（Host 上限 500），
            // 这样窗口不大时一次就追平最新；追不平则由界面如实说「还有更新的没读」。
            put("limit", 500)
            if (cursor != null) put("cursor", cursor)
        })
        if (!sent) updateState {
            it.copy(diagnosticRequest = null, diagnosticPage = DiagnosticPageView(requestId, emptyList(), error = L10n.tr("记录读取未发送，请连接电脑后重试")))
        }
    }

    /** Reconcile provider summaries on demand while preserving the connection's other domains. */
    fun refreshProviderModel() = refreshHostModel(listOf("providers"), force = true)

    private val importDelivery = ExternalImportDelivery()
    private class ImportUpload(
        val task: UploadTask, val channel: Any, val current: () -> Boolean,
        val result: CompletableDeferred<String?> = CompletableDeferred(),
    ) {
        @Volatile var uploadId: String? = null
        @Volatile var activity = SystemClock.elapsedRealtime()
        val reading = AtomicBoolean(false)
    }
    private class ImportWait(
        val attempt: ExternalImportAttempt, val target: ExternalImportTarget, val query: Boolean,
        val reply: CompletableDeferred<ExternalImportReceipt> = CompletableDeferred(),
    )
    @Volatile private var importUpload: ImportUpload? = null
    @Volatile private var importWait: ImportWait? = null

    private class ImportLaunchWait(val launch: ExternalImportLaunch, val requestId: String, val query: Boolean,
        val reply: CompletableDeferred<ImportLaunchResult> = CompletableDeferred())
    @Volatile private var importLaunchWait: ImportLaunchWait? = null
    private val importLaunchGate = Mutex()

    internal fun canLaunchExternalImport(): Boolean = shouldConnect && mutableState.value.let {
        it.sessionConfigurationSupported && it.canOperateSessions && it.homeDirectoryReceived
    } && relay.externalImportChannel() != null

    suspend fun launchImport(batch: ExternalImportBatch, inbox: ExternalImportStore, agent: String, cwd: String, instruction: String,
                             phase: (ImportPhase) -> Unit = {}) = withContext(Dispatchers.IO) {
        if (!importLaunchGate.tryLock()) reject(ImportProblem.BUSY)
        try {
            val channel = relay.externalImportChannel() ?: reject(ImportProblem.HOST_UPGRADE)
            if (!canLaunchExternalImport()) reject(ImportProblem.HOST_UPGRADE)
            val state = mutableState.value
            val config = state.sessionConfiguration
            val snapshot = config.snapshot ?: reject(ImportProblem.LAUNCH_CONFIGURATION)
            if (!state.allowsAgentSource(agent) || config.requestId != null || config.error != null || snapshot.agentKind != agent || snapshot.cwd != cwd ||
                agent !in (state.launchableAgents ?: state.supportedAgents).orEmpty()) reject(ImportProblem.LAUNCH_CONFIGURATION)
            val launch = ExternalImportLaunch("import-launch:" + UUID.randomUUID(), hostId, externalImportPairingKey(pairing),
                pairing.hostName ?: hostId, agent, cwd, instruction)
            externalImportMessage(batch.text, instruction, L10n.tr("请查看附件。"), L10n.tr("导入的内容："))
            inbox.reserveLaunch(batch.id, launch)
            val current = mutableState.value
            if (!matchesImportLaunch(launch) || relay.externalImportChannel() !== channel || current.agentModelEpoch != state.agentModelEpoch ||
                !current.allowsAgentSource(agent) || current.sessionConfiguration != config) {
                inbox.failLaunch(batch.id, launch.id)
                reject(ImportProblem.LAUNCH_CONFIGURATION)
            }
            continueImportLaunch(batch, inbox, launch, requestImportLaunch(launch, channel, snapshot), phase)
        } finally { importLaunchGate.unlock() }
    }

    suspend fun recoverImportLaunch(batch: ExternalImportBatch, inbox: ExternalImportStore, phase: (ImportPhase) -> Unit = {}) = withContext(Dispatchers.IO) {
        if (!importLaunchGate.tryLock()) reject(ImportProblem.BUSY)
        try {
            val launch = batch.launch ?: reject(ImportProblem.TARGET_UNAVAILABLE)
            if (launch.failed || batch.attempt != null || !matchesImportLaunch(launch)) reject(ImportProblem.TARGET_UNAVAILABLE)
            val channel = relay.externalImportChannel() ?: reject(ImportProblem.HOST_UPGRADE)
            continueImportLaunch(batch, inbox, launch, requestImportLaunch(launch, channel, null), phase)
        } finally { importLaunchGate.unlock() }
    }

    private fun matchesImportLaunch(launch: ExternalImportLaunch) =
        hostId == launch.hostId && externalImportPairingKey(pairing) == launch.pairingKey && canLaunchExternalImport()

    private suspend fun continueImportLaunch(batch: ExternalImportBatch, inbox: ExternalImportStore, launch: ExternalImportLaunch,
                                             result: ImportLaunchResult, phase: (ImportPhase) -> Unit) {
        if (result == ImportLaunchResult.Failed) { inbox.failLaunch(batch.id, launch.id); return }
        if (result !is ImportLaunchResult.Ready || !matchesImportLaunch(launch)) return
        val bound = inbox.bindLaunch(batch.id, launch, result.sessionId)
        val target = checkNotNull(bound.destination?.target)
        repeat(50) {
            if (!matchesImportLaunch(launch)) return
            val runtime = importRuntime(target)
            if (runtime != null && (runtime.agentKind ?: mutableState.value.sessions[target.sessionId]?.agentKind ?: "pi") == launch.agent) {
                deliverImport(bound, inbox, launch.instruction, phase)
                return
            }
            delay(100)
        }
        reject(ImportProblem.TARGET_UNAVAILABLE)
    }

    private suspend fun requestImportLaunch(launch: ExternalImportLaunch, channel: Any, config: SessionConfigurationSnapshot?): ImportLaunchResult {
        val request = "import-launch:" + UUID.randomUUID()
        val wait = ImportLaunchWait(launch, request, config == null)
        importLaunchWait = wait
        try {
            if (!relay.sendExternalImport(buildJsonObject {
                put("type", if (config == null) "session.launch.read" else "session.launch"); put("protocolVersion", PROTOCOL_VERSION)
                put("requestId", request); put("launchId", launch.id)
                if (config != null) {
                    put("agentKind", launch.agent); put("cwd", launch.cwd); put("binding", config.binding)
                    put("revision", config.revision); put("values", config.values.payload())
                    put("spawnMode", mutableState.value.sessionSpawnMode(null))
                }
            }, channel)) return ImportLaunchResult.Unconfirmed
            val start = SystemClock.elapsedRealtime()
            val window = if (config == null) 20_000L else 90_000L
            while (relay.externalImportChannel() === channel && SystemClock.elapsedRealtime() - start < window) {
                withTimeoutOrNull(250) { wait.reply.await() }?.let { return it }
            }
            return ImportLaunchResult.Unconfirmed
        } finally { importLaunchWait = null }
    }

    private fun importPairingReady(target: ExternalImportTarget): Boolean {
        val state = mutableState.value
        return shouldConnect && target.hostId == hostId && target.pairingKey == externalImportPairingKey(pairing) &&
            state.canOperateSessions && state.homeDirectoryReceived
    }

    private fun importRuntime(target: ExternalImportTarget): RuntimeSummary? = if (importPairingReady(target)) {
        mutableState.value.externalImportRuntimes().firstOrNull { it.sessionId == target.sessionId && it.cwd == target.cwd }
    } else null

    suspend fun deliverImport(batch: ExternalImportBatch, inbox: ExternalImportStore, instruction: String?,
                              phase: (ImportPhase) -> Unit = {}) = withContext(Dispatchers.IO) {
        val target = batch.destination?.target ?: reject(ImportProblem.TARGET_UNAVAILABLE)
        val connection = generation
        val epoch = mutableState.value.agentModelEpoch
        val channel = relay.externalImportChannel()
        fun paired() = generation == connection && importPairingReady(target)
        fun capable() = paired() && channel != null && relay.externalImportChannel() === channel
        fun current() = if (paired() && epoch == mutableState.value.agentModelEpoch) importRuntime(target) else null
        if (instruction == null) {
            importDelivery.check(batch, inbox, ::capable) { attempt, _ -> waitForExternalImport(attempt, target, channel!!, null) }
        } else {
            importDelivery.send(batch, inbox, instruction, ::current, ::capable,
                upload = { source, id -> uploadExternalImport(source, target, id, channel!!) { capable() && current()?.runtimeId == id } },
                request = { attempt, command -> waitForExternalImport(attempt, target, channel!!, command) }, phase = phase)
        }
    }

    private suspend fun uploadExternalImport(source: ImportUploadSource, target: ExternalImportTarget, runtimeId: String,
                                             channel: Any, current: () -> Boolean): String {
        val hash = ArtifactUploadStore.inspectImport(source)
        if (!current()) reject(ImportProblem.TARGET_UNAVAILABLE)
        val task = UploadTask(taskId = "import:" + UUID.randomUUID(), runtimeId = runtimeId, hostId = hostId, sourceUri = "",
            displayName = source.metadata.name, size = source.metadata.bytes, sha256 = hash, directory = uploadDirectoryFor(target.cwd, hash))
        val transfer = ImportUpload(task, channel, current)
        artifactUploadStore.registerImport(task, source.file)
        importUpload = transfer
        var verified = false
        try {
            if (!relay.sendExternalImport(buildJsonObject {
                put("type", "file.upload.init"); put("protocolVersion", PROTOCOL_VERSION); put("requestId", task.taskId)
                put("runtimeId", runtimeId); put("directory", task.directory); put("fileName", task.displayName)
                put("sha256", task.sha256); put("size", task.size); put("importTarget", target.wire())
            }, channel)) reject(ImportProblem.TARGET_UNAVAILABLE)
            while (current() && SystemClock.elapsedRealtime() - transfer.activity < 30_000) {
                withTimeoutOrNull(250) { transfer.result.await() ?: reject(ImportProblem.UPLOAD_FAILED) }?.let {
                    verified = true
                    return it
                }
            }
            reject(ImportProblem.UPLOAD_FAILED)
        } finally {
            importUpload = null
            if (!verified) transfer.uploadId?.let { relay.cancelExternalImport(it, channel) }
            artifactUploadStore.releaseImport(task.taskId)
        }
    }

    private suspend fun waitForExternalImport(attempt: ExternalImportAttempt, target: ExternalImportTarget,
                                              channel: Any, command: JsonObject?): ExternalImportReceipt {
        val wait = ImportWait(attempt, target, command == null)
        importWait = wait
        try {
            if (!relay.sendExternalImport(attempt.wire(target, command), channel)) return ExternalImportReceipt.UNCONFIRMED
            val elapsed = SystemClock.elapsedRealtime()
            val timeout = if (wait.query) 10_000L else 65_000L
            while (relay.externalImportChannel() === channel && SystemClock.elapsedRealtime() - elapsed < timeout) {
                withTimeoutOrNull(250) { wait.reply.await() }?.let { return it }
            }
            return ExternalImportReceipt.UNCONFIRMED
        } finally { importWait = null }
    }

    /** Consumes only scoped replies; legacy composer uploads keep their original handler. */
    private fun consumeExternalImport(message: JsonObject): Boolean {
        if (message.containsKey("protocolVersion") && supportedProtocolVersion(message["protocolVersion"]) == null) return false
        val type = message.importString("type") ?: return false
        if (type == "session.launch.result" || type == "protocol.error") {
            val requestId = message.importString("requestId")
            if (requestId?.startsWith("import-launch:") == true) {
                importLaunchWait?.takeIf { it.requestId == requestId }?.let { wait ->
                    wait.launch.result(message, wait.query)?.let(wait.reply::complete)
                }
                return true
            }
        }
        val wait = importWait
        if (wait != null) {
            val (ours, receipt) = importReceiptFor(message, wait.attempt, wait.target, wait.query)
            if (ours) { if (receipt != null) wait.reply.complete(receipt); return true }
        } else if (type == "external-import.result") return true
        if (!type.startsWith("file.upload.") && type != "protocol.error") return false
        val upload = importUpload
        val id = message.importString("uploadId")
        val requestId = message.importString("requestId")
        if (upload == null || (requestId != upload.task.taskId && (id == null || id != upload.uploadId))) {
            if (requestId?.startsWith("import:") != true) return false
            // The user may have left while the ready receipt was still in flight.
            if (type == "file.upload.ready" && id != null) {
                relay.externalImportChannel()?.let { relay.cancelExternalImport(id, it) }
            }
            return true
        }
        val task = upload.task
        fun num(key: String) = (message[key] as? JsonPrimitive)?.longOrNull
        if (!upload.current() || upload.result.isCompleted) {
            if (type == "file.upload.ready" && id != null) relay.cancelExternalImport(id, upload.channel)
            return true
        }
        when (type) {
            "file.upload.ready" -> {
                val size = num("receivedBytes")
                if (requestId != task.taskId || upload.uploadId != null || id.isNullOrBlank() || id.length > 256 || size == null || size !in 0L..task.size) {
                    upload.result.complete(null)
                } else { upload.uploadId = id; upload.activity = SystemClock.elapsedRealtime() }
            }
            "file.upload.read" -> {
                val offset = num("offset") ?: return true
                val length = num("length") ?: return true
                if (id == null || upload.uploadId != id || offset !in 0L..task.size || length !in 1..1_048_576L || length > task.size - offset ||
                    !upload.reading.compareAndSet(false, true)) return true
                upload.activity = SystemClock.elapsedRealtime()
                scope.launch(Dispatchers.IO) {
                    try {
                        if (importUpload !== upload || !upload.current()) return@launch
                        val bytes = artifactUploadStore.read(task.taskId, offset, length.toInt())
                        if (bytes.size.toLong() != length) upload.result.complete(null)
                        else if (importUpload === upload && upload.current()) relay.sendUploadChunk(task.runtimeId, id, offset, bytes, upload.channel)
                    } catch (cancelled: CancellationException) { throw cancelled }
                    catch (_: Exception) { upload.result.complete(null) }
                    finally { upload.reading.set(false) }
                }
            }
            "file.upload.progress" -> if (id != null && id == upload.uploadId && num("receivedBytes")?.let { it in 0L..task.size } == true)
                upload.activity = SystemClock.elapsedRealtime()
            "file.upload.finished" -> if (id != null && id == upload.uploadId) upload.result.complete(task.verifiedImportPath(message))
            "file.upload.failed", "protocol.error" -> upload.result.complete(null)
        }
        return true
    }

    /** ADR-0049 §6.4 `archive`：卡片立即移到目标列表；回执、断线、期限与核对全部交给账本（替代原 30 秒超时）。 */
    fun setSessionArchived(sessionId: String, archived: Boolean): Boolean {
        val state = mutableState.value
        val agentKind = state.sessions[sessionId]?.agentKind
            ?: state.runtimes.values.firstOrNull { it.sessionId == sessionId || it.runtimeId == sessionId }?.agentKind
            ?: return false
        if (!state.canArchiveSessionKind(agentKind, sessionId)) return false
        if (state.connection != RelayConnection.ONLINE || state.hostId.isNullOrBlank()) {
            updateState { it.sessionFailure(sessionId, L10n.tr("尚未连接到电脑，连接建立后才能操作会话")) }
            return false
        }
        val requestId = UUID.randomUUID().toString()
        var created = false
        updateState { current ->
            val (next, creation) = current.createArchive(requestId, sessionId, agentKind, archived, System.currentTimeMillis())
            created = creation is LedgerCreation.Created
            if (created) next else current
        }
        if (!created) return false
        val sent = relay.sendDeviceMessage(buildJsonObject {
            put("type", "session.archive")
            put("protocolVersion", PROTOCOL_VERSION)
            put("requestId", requestId)
            put("agentKind", agentKind)
            put("sessionId", sessionId)
            put("archived", archived)
        })
        if (!sent) {
            updateState { it.copy(ledger = it.ledger.remove(requestId)).sessionFailure(sessionId, L10n.tr("会话操作未发送，请连接电脑后重试")) }
            return false
        }
        updateState { it.ledgerWritten(requestId, System.currentTimeMillis()) }
        return true
    }

    // An IO reply must either save before shutdown (and unpair cleanup), or not write at all.
    private val downloadBrowserWriteLock = Any()

    fun openDownloadBrowser() = browseDownloadDirectory(mutableState.value.lastDownloadBrowserPath?.takeIf(String::isNotEmpty))
    fun browseDownloadDirectory(path: String?) = browseSessions(path, forDownload = true)

    /** 新建会话与下载共用的只读浏览。path 为空返回盘符 / 根。 */
    fun browseSessions(path: String? = null) = browseSessions(path, forDownload = false)

    private fun browseSessions(path: String?, forDownload: Boolean) {
        if (!shouldConnect) return
        val requestId = UUID.randomUUID().toString()
        val current = mutableState.value.sessionBrowse?.takeIf { it.forDownload == forDownload }
        val sent = sendSessionPayload(
            requestId = requestId,
            payload = buildJsonObject {
                put("type", "session.browse")
                put("protocolVersion", PROTOCOL_VERSION)
                put("requestId", requestId)
                if (!path.isNullOrBlank()) put("path", path)
            },
            register = {
                it.copy(
                    sessionBrowse = SessionBrowseState(
                        requestId = requestId,
                        path = path,
                        parent = current?.takeIf { state -> state.path == path }?.parent,
                        entries = current?.takeIf { state -> state.path == path }?.entries ?: emptyList(),
                        isLoading = true,
                        forDownload = forDownload,
                    ),
                )
            },
            rollback = { if (it.sessionBrowse?.requestId == requestId) it.copy(sessionBrowse = current) else it },
        )
        if (!sent) return
        scope.launch {
            delay(15_000)
            updateState { state ->
                val browse = state.sessionBrowse
                if (browse?.requestId == requestId && browse.isLoading) {
                    state.copy(sessionBrowse = browse.copy(isLoading = false, error = L10n.tr("目录读取超时，请重试")))
                } else state
            }
        }
    }

    /** 浏览器下钻到子目录（name 拼到当前 path 上，根层级的 name 本身就是完整路径）。 */
    fun browseInto(name: String, forDownload: Boolean = false) {
        val browse = mutableState.value.sessionBrowse ?: return
        if (browse.forDownload != forDownload || browse.isLoading || browse.error != null || browse.entries.none { it.name == name && it.isDir }) return
        browseSessions(remoteBrowsePath(browse.path, name), forDownload)
    }

    fun browseUp(forDownload: Boolean = false) {
        val browse = mutableState.value.sessionBrowse ?: return
        if (browse.forDownload != forDownload || browse.isLoading) return
        browseSessions(browse.parent?.takeIf(String::isNotBlank), forDownload)
    }

    fun dismissBrowse(forDownload: Boolean = false) {
        updateState { state ->
            if (state.sessionBrowse?.forDownload == forDownload) state.copy(sessionBrowse = null) else state
        }
    }

    /** L1：继续已有会话——cwd 与 agentKind 都来自会话记录，手机只需要 sessionId。 */
    fun activateSession(sessionId: String, requestedMode: String? = null) {
        val state = mutableState.value
        val unified = isCodexCatalogId(sessionId)
        if (unified && !state.unifiedCodexHistory) return
        if (unified && requestedMode == null) {
            state.runtimes.values.singleOrNull { it.codexCatalogId == sessionId }?.let { selectRuntime(it.runtimeId); return }
        }
        val modes = if (unified) state.codexResumeModes(sessionId) else emptyList()
        val mode = requestedMode ?: modes.singleOrNull()
        if (unified && mode !in modes) return
        val kimiKind = kimiKind(state.sessions[sessionId]?.agentKind, sessionId)
        val kimi = kimiKind != null
        if (!state.supportsKimiCode(kimiKind, sessionId)) return
        if ((sessionId.startsWith("openclaw:") && !state.openClawNegotiated) || (sessionId.startsWith("$AGY_KIND:") && !state.agyNegotiated) || (sessionId.startsWith("agy-desktop:") && !state.agyDesktopNegotiated) || !supportsGeminiWeb(state.sessions[sessionId]?.agentKind, sessionId, state.geminiWebNegotiated) || ((sessionId.startsWith("ext.") || AgentCatalog.isExtKind(state.sessions[sessionId]?.agentKind)) && !state.extAgentsNegotiated)) return
        mutableState.value.codexProviderMismatch(sessionId)?.let { reason ->
            updateState { it.sessionFailure(sessionId, reason) }
            return
        }
        if (mutableState.value.sessions[sessionId]?.archived == true) {
            updateState { it.sessionFailure(sessionId, L10n.tr("请先恢复这个已归档会话")) }
            return
        }
        val resolvedKind = if (unified) "codex" else kimiKind ?: state.sessions[sessionId]?.agentKind
        val headlessResume = kimi || requiresHeadlessActivation(resolvedKind, sessionId)
        activateTarget(buildJsonObject {
            put("type", "resume")
            put("sessionId", sessionId)
            resolvedKind?.let { put("agentKind", it) }
        }, if (unified) "auto" else if (headlessResume) "headless" else null, mode)
    }

    private fun validateNewSessionTarget(expectedHostId: String?): Boolean {
        if (mutableState.value.canCreateSessionOn(expectedHostId)) return true
        updateState { it.composerFailure(null, L10n.tr("目标电脑已变更、未连接或正在创建会话，请返回目录重试")) }
        return false
    }

    /** L2：在指定目录新建会话（agentKind = pi | codex）。 */
    /** [spawnMode] overrides the Host-negotiated default; the UI-02 capture harness asks for `headless`. */
    fun createSession(agentKind: String, cwd: String, expectedHostId: String?, spawnMode: String? = null): Boolean {
        if (agentKind == "openclaw" && !mutableState.value.canLaunchOpenClaw() || agentKind == AGY_KIND && !mutableState.value.canLaunchAgy() || agentKind == AGY_DESKTOP_KIND && !mutableState.value.canLaunchAgyDesktop() || agentKind == GEMINI_WEB_KIND && !mutableState.value.canLaunchGeminiWeb() || (AgentCatalog.isExtKind(agentKind) && !mutableState.value.extAgentsNegotiated)) return false
        if (!validateNewSessionTarget(expectedHostId)) return false
        if (requiresConfiguredSessionCreate(agentKind)) {
            return createConfiguredSession(agentKind, cwd, configuredCreateSessionSpawnMode(agentKind, spawnMode)) != null
        }
        if (mutableState.value.supportsSessionConfiguration(agentKind) && spawnMode != "headless") return createConfiguredSession(agentKind, cwd, spawnMode) != null
        return activateTarget(buildJsonObject {
            put("type", "new")
            put("agentKind", agentKind)
            put("cwd", cwd)
        }, spawnMode)
    }

    private fun activateTarget(target: JsonObject, spawnMode: String? = null, codexLaunchMode: String? = null): Boolean {
        val state = mutableState.value
        val kind = codexLaunchMode?.let(::codexModeKind) ?: (target["agentKind"] as? JsonPrimitive)?.contentOrNull
        if (kind != null && !state.allowsAgentSource(kind) || codexLaunchMode != null && !state.unifiedCodexHistory) return false
        lastSessionRestorer.cancel()
        val requestId = UUID.randomUUID().toString()
        // ADR-0049 §6.8：立即进入该会话的聊天页并显示“启动中”，草稿和消息先归属启动请求。
        val fields = target.mapNotNull { (key, value) -> (value as? JsonPrimitive)?.contentOrNull?.let { key to it } }.toMap()
        val resumed = fields["sessionId"]?.takeIf { fields["type"] == "resume" }
        val title = resumed?.let { mutableState.value.sessionDisplayName(it) }
            ?: fields["cwd"]?.trimEnd('/', '\\')?.substringAfterLast('/')?.substringAfterLast('\\')?.ifBlank { null } ?: L10n.tr("新会话")
        val sent = sendSessionPayload(
            requestId = requestId,
            payload = state.sessionActivationRequest(requestId, target, spawnMode, codexLaunchMode),
            register = {
                detachConfiguredLaunchSelection(it)
                it.copy(
                sessionActivateRequests = it.sessionActivateRequests + requestId,
                sessionActivateTargets = if (target["type"]?.jsonPrimitive?.contentOrNull == "resume") {
                    target["sessionId"]?.jsonPrimitive?.contentOrNull?.let { id -> it.sessionActivateTargets + (requestId to id) } ?: it.sessionActivateTargets
                } else it.sessionActivateTargets,
                activatedSessionToOpen = null,
                sessionConfiguration = if (fields["type"] == "new") it.sessionConfiguration.copy(launchError = null, waitingForLaunchJournal = false) else it.sessionConfiguration,
            ).createLaunch(requestId, fields, title, System.currentTimeMillis(), spawnModeOverride = spawnMode, codexLaunchMode = codexLaunchMode).first },
            rollback = { it.copy(
                sessionActivateRequests = it.sessionActivateRequests - requestId,
                sessionActivateTargets = it.sessionActivateTargets - requestId,
                ledger = it.ledger.remove(requestId),
                launching = it.launching?.takeIf { launch -> launch.requestId != requestId },
                selectedRuntimeId = it.selectedRuntimeId.takeIf { id -> id != "launch:$requestId" },
            ) },
        )
        if (sent) updateState { it.ledgerWritten(requestId, System.currentTimeMillis()) }
        // V13 / ADR-0049 §6.8：恢复已有会话时，启动页先显示本地缓存的历史，会话上线后由真实会话接替。
        val pairedDevice = device
        if (sent && resumed != null && pairedDevice != null && mutableState.value.sessions[resumed]?.hasHistoryCache == true &&
            mutableState.value.sessionGraphForSession(resumed) == null) {
            scope.launch(Dispatchers.IO) { loadCachedSessionGraph(pairedDevice, resumed) }
        }
        return sent
    }

    internal fun recoveredLaunchDraft(id: String): RecoveredLaunchDraft? = configuredLaunchJournal.snapshot(id)?.recoveredLaunchDraft()

    fun reviewPreviousLaunch() {
        var opened: String? = null
        updateState { current ->
            val id = configuredLaunchJournal.pending.firstNotNullOfOrNull { record ->
                record["launchId"]?.jsonPrimitive?.contentOrNull?.takeIf { current.launch(it)?.following != true }
            } ?: return@updateState current
            val saved = configuredLaunchJournal.snapshot(id) ?: return@updateState current
            if (!configuredLaunchJournal.acceptsResult(id)) return@updateState current
            if (current.launching?.requestId != id) detachConfiguredLaunchSelection(current)
            opened = id
            current.restoreConfiguredLaunchRecord(id, saved, System.currentTimeMillis(), show = true)
        }
        opened?.let(::recoverConfiguredLaunch)
    }

    fun canAbandonConfiguredLaunch(requestId: String): Boolean = mutableState.value.launch(requestId)
        ?.canAbandonConfiguredLaunch(configuredLaunchJournal.snapshot(requestId)?.get("launchId")?.jsonPrimitive?.contentOrNull) == true

    fun isRejectedConfiguredLaunch(requestId: String): Boolean = configuredLaunchJournal.snapshot(requestId)?.isRejectedLaunch == true

    /** Leave a failed launch, or explicitly stop waiting without closing a possible native session. */
    suspend fun abandonConfiguredLaunch(id: String, mayReturnToDraft: () -> Boolean): Boolean {
        val (write, firstId) = synchronized(stateWriterLock) {
            val launch = mutableState.value.launchPage?.takeIf { it.requestId == id } ?: return false
            val saved = configuredLaunchJournal.snapshot(id) ?: return false
            if (launch.endingWait || !launch.canAbandonConfiguredLaunch(id)) return false
            val write = configuredLaunchJournal.abandon(id) ?: return false
            // The writer lock makes this fence and result reduction mutually exclusive.
            mutableState.value = mutableState.value.copy(launching = launch.copy(endingWait = true))
            write to saved["firstMessageId"]?.jsonPrimitive?.contentOrNull
        }
        // Leaving Compose must not cancel cleanup of a write already handed to the journal.
        return withContext(NonCancellable) {
            val persisted = write.await()
            var navigate = false
            updateState { current ->
                if (persisted) {
                    navigate = current.launchPage?.let { it.requestId == id && it.following } == true && shouldConnect
                    current.retireConfiguredLaunchState(id, firstId)
                } else current.launch(id)?.let {
                    current.updateLaunch(it.copy(endingWait = false, failure = L10n.tr("无法保存启动恢复记录，请重试")))
                } ?: current
            }
            if (persisted && firstId != null) scope.launch(Dispatchers.IO) { draftStore.removeWaiting(firstId) }
            navigate
        } && currentCoroutineContext().isActive && mutableState.value.selectedRuntimeId == null && mayReturnToDraft()
    }

    /** 启动失败或未确认后在聊天页原位重试：同一目标、新的请求（L6）。 */
    fun retryLaunch() {
        val launch = mutableState.value.launchPage ?: return
        if (launch.failure == null && !launch.unconfirmed) return
        if (launch.configured) {
            if (configuredLaunchJournal.acceptsResult(launch.requestId)) recoverConfiguredLaunch(launch.requestId)
            return
        }
        updateState { it.copy(launching = null, sessionActivateRequests = it.sessionActivateRequests - launch.requestId) }
        val kind = launch.target["agentKind"] ?: launch.target["sessionId"]?.let { kimiKind(null, it) }
        if (!mutableState.value.supportsKimiCode(kind, launch.target["sessionId"]) && kind != null) return
        if (kind in setOf(KIMI_CODE_KIND, KIMI_CODE_DESKTOP_KIND) && launch.target["type"] == "new") return
        val sessionId = launch.target["sessionId"]
        val headlessRetry = requiresHeadlessActivation(kind, sessionId)
        activateTarget(buildJsonObject { launch.target.forEach { (key, value) -> put(key, value) } },
            if (headlessRetry) "headless" else launch.spawnModeOverride, launch.codexLaunchMode)
    }

    fun loadAgentProviders(kind: String) {
        if (kind !in DIAL_PROVIDER_GROUPS) return
        var accepted = false
        updateState { state ->
            if (state.agentProviders.hasActiveMutation ||
                state.connection != RelayConnection.ONLINE ||
                state.hostId.isNullOrBlank() ||
                !state.e2eReady
            ) {
                state
            } else {
                accepted = true
                state.copy(
                    agentProviders = state.agentProviders.copy(
                        kind = kind,
                        hostId = state.hostId,
                        providers = state.providersForKind(kind),
                        loading = true,
                        error = null,
                        notice = null,
                    ),
                )
            }
        }
        if (accepted) refreshProviderModel()
    }

    fun switchAgentProvider(provider: AgentProvider, expectedHostId: String?) {
        val current = mutableState.value
        if (expectedHostId == null || expectedHostId != current.hostId ||
            current.agentProviders.hasActiveMutation || provider !in current.providersForKind(provider.kind)
        ) {
            updateState { it.copy(agentProviders = it.agentProviders.copy(error = L10n.tr("目标电脑或供应商列表已变化，请刷新后重试"))) }
            return
        }
        requestAgentProviders(provider.kind, provider.id, !provider.enabled)
    }

    fun querySubscription(provider: AgentProvider, expectedHostId: String?) {
        val request = UUID.randomUUID().toString()
        var accepted = false
        updateState { state ->
            if (expectedHostId == null || state.hostId != expectedHostId ||
                !state.canUseProviders(provider.kind) || provider !in state.providersForKind(provider.kind) ||
                !provider.enabled || !provider.subscriptionSupported
            ) {
                state
            } else {
                accepted = true
                state.beginSubscriptionQuery(provider, request)
            }
        }
        if (!accepted) return
        val sent = relay.sendDeviceMessage(buildJsonObject {
            put("type", "provider.subscription"); put("protocolVersion", PROTOCOL_VERSION)
            put("requestId", request); put("kind", provider.kind); put("id", provider.id)
        })
        if (!sent) {
            updateState { it.failSubscriptionQuery(request, L10n.tr("配额查询未发送，请重新连接")) }
            return
        }
        scope.launch {
            delay(45_000)
            updateState { state -> if (state.hostId == expectedHostId && state.agentProviders.quotaRequestId == request)
                state.failSubscriptionQuery(request, L10n.tr("配额查询超时，请稍后重试")) else state }
        }
    }

    fun removeAgentProviders(providers: List<AgentProvider>, expectedHostId: String?) {
        val current = mutableState.value
        if (current.hostId != expectedHostId || !current.e2eReady || current.connection != RelayConnection.ONLINE ||
            !current.agentProviders.canRemove(providers, expectedHostId)) {
            updateState { it.copy(agentProviders = it.agentProviders.copy(error = L10n.tr("目标电脑或供应商列表已变化，请刷新后重试"))) }
            return
        }
        updateState { it.copy(agentProviders = it.agentProviders.copy(
            pendingRemovals = providers, removalCount = providers.size, loading = true, error = null, notice = null)) }
        sendNextProviderRemoval(expectedHostId)
    }

    private fun sendNextProviderRemoval(expectedHostId: String?) {
        val current = mutableState.value
        val catalog = current.agentProviders
        if (catalog.requestId != null || catalog.pendingRemovals.isEmpty()) return
        val provider = catalog.pendingRemovals.first()
        if (expectedHostId != current.hostId || catalog.hostId != expectedHostId || !current.e2eReady ||
            current.connection != RelayConnection.ONLINE || !provider.removable || provider !in catalog.providers) {
            updateState { it.copy(agentProviders = it.agentProviders.stopOperation(L10n.tr("目标电脑或供应商列表已变化，请刷新确认结果"))) }
            return
        }
        requestAgentProviders(provider.kind, provider.id, false)
    }

    private fun requestAgentProviders(kind: String, id: String?, enabled: Boolean) {
        val current = mutableState.value
        val hostId = current.hostId
        if (hostId == null || !current.e2eReady || current.connection != RelayConnection.ONLINE) {
            updateState { it.copy(agentProviders = AgentProvidersState(kind = kind, hostId = hostId, error = L10n.tr("请先连接已配对的电脑"))) }
            return
        }
        val requestId = UUID.randomUUID().toString()
        updateState {
            val cleared = it.clearProviderQuota(kind)
            cleared.copy(
                agentProviders = cleared.agentProviders.copy(
                    kind = kind,
                    hostId = hostId,
                    requestId = requestId,
                    loading = true,
                    error = null,
                    notice = null,
                    providers = if (cleared.agentProviders.kind == kind && cleared.agentProviders.hostId == hostId) {
                        cleared.agentProviders.providers
                    } else emptyList(),
                ),
            )
        }
        val sent = relay.sendDeviceMessage(buildJsonObject {
            put("type", if (id == null) "provider.list" else "provider.switch")
            put("protocolVersion", PROTOCOL_VERSION); put("requestId", requestId); put("kind", kind)
            if (id != null) { put("id", id); put("enabled", enabled) }
        })
        if (!sent) updateState { it.copy(agentProviders = it.agentProviders.stopOperation(L10n.tr("供应商操作未发送，请重新连接"))) }
        scope.launch {
            delay(90_000)
            updateState { state ->
                if (state.agentProviders.requestId == requestId && state.hostId == hostId) state.copy(agentProviders = state.agentProviders.stopOperation(L10n.tr("操作超时，请刷新以确认实际状态"))) else state
            }
        }
    }

    fun clearActivationNotice() {
        updateState { it.copy(sessionActivation = null) }
    }

    private fun sendSessionPayload(
        requestId: String,
        payload: JsonObject,
        register: (RemoteState) -> RemoteState,
        rollback: (RemoteState) -> RemoteState,
    ): Boolean {
        val current = mutableState.value
        if (current.connection != RelayConnection.ONLINE || current.hostId.isNullOrBlank()) {
            updateState { it.conversationFailure(it.selectedRuntimeId, L10n.tr("尚未连接到电脑，连接建立后才能操作会话")) }
            return false
        }
        // 先登记再发送：响应走独立协程回来，登记必须先于 reducer 可能看到响应。
        updateState(register)
        if (!relay.sendDeviceMessage(payload)) {
            updateState { rollback(it).copy(sessionListError = L10n.tr("会话操作未发送，请连接电脑后重试")) }
            return false
        }
        return true
    }

    /**
     * Stops this connection for good. Store cleanup and the pairing record belong to the hub,
     * which still has to serve the other Host connections.
     */
    fun shutdown() {
        synchronized(downloadBrowserWriteLock) { shouldConnect = false }
        browserPreview.resetConnection()
        imageThumbnails.resetConnection()
        remoteDesktop.close()
        closeToolDetail()
        closeChangeViewer()
        startupJob?.cancel()
        launchJournalJob?.cancel()
        changeSummaryJob.cancel()
        homePresentationJob.cancel()
        updateState { state -> state.sessionReads.values.filter { it.phase.active }.fold(state.copy(sessionBrowse = null)) { next, read ->
            next.finishHistoryRead(read.operationId, SessionReadPhase.CANCELLED)
        } }
        pairingAwaitingAccept = false
        handshakeStalled = false
        generation += 1
        synchronized(appForegroundLock) {
            backgroundGraceGeneration += 1L
            backgroundGraceJob?.cancel()
            backgroundGraceJob = null
        }
        reconnectJob?.cancel()
        relayEventJob?.cancel()
        relayEventJob = null
        relay.disconnect()
        lastSessionRestorer.cancel()
    }

    /**
     * 回到上次打开的会话（spec 第 16 行、§14 B7）。
     *
     * 手机只是遥控器：电脑上的 Pi 进程不受手机掉线影响，重连/重启后就该回到原处接着看，
     * 而不是把用户丢回列表、逼他「重新拉」一次——重新拉会再发一遍 `session.activate`，
     * 在电脑上多起一个**重复的 Pi 进程**（同一会话被两个进程打开）。
     *
     * 先按 sessionId 找（Pi 进程可能换了 runtimeId），再按 runtimeId 兜底。
     */
    private fun maybeRestoreLastSession(current: RemoteState) {
        // Neither the relay's online event nor E2E readiness authorizes restoring a
        // native session over Bot. Keep the record for a confirmed Classic fallback.
        val mode = OrbisAppModeState.current
        if (current.prefersBotHome(mode) || (mode == OrbisAppMode.Bot && !current.homeDirectoryReceived)) return
        val saved = lastSessionToRestore
        if (saved != null && current.deviceId != null && current.deviceId != saved.deviceId) {
            // 记录属于另一台电脑（理论上 unpair 已清过），直接作废。
            lastSessionStore.clear(pairing.hostId)
        }
        when (val target = lastSessionRestorer.next(current, saved)) {
            is LastSessionRestoreTarget.Runtime -> selectRuntime(target.runtimeId)
            is LastSessionRestoreTarget.History -> openCachedSession(target.sessionId, restoringLastSession = true)
            null -> Unit
        }
        // Selection is synchronous. Wait for one directory pass, not for an absent
        // runtime that may never come online. Later retries retain normal semantics.
        if (current.awaitingInitialRestore) updateState { it.copy(awaitingInitialRestore = false) }
    }

    /** Runtime is the interaction window; its current session follows its metadata. */
    fun selectRuntime(runtimeId: String?) {
        if (mutableState.value.selectedRuntimeId != runtimeId) browserPreview.close()
        lastSessionRestorer.cancel()
        closeToolDetail()
        closeChangeViewer()
        runtimeId?.let { refreshAgentModel(it) }
        var runtime: RuntimeSummary? = null
        var conversation: RuntimeConversation? = null
        var graph: SessionGraph? = null
        var needsSessionRefresh = false
        updateState { latest ->
            val candidate = runtimeId?.let(latest.runtimes::get)
            val candidateConversation = runtimeId?.let(latest.conversations::get)
            val candidateGraph = candidate?.let { latest.sessionGraphForRuntime(it.runtimeId) }
            runtime = candidate
            conversation = candidateConversation
            graph = candidateGraph
            needsSessionRefresh = candidate?.sessionGraphSync == true &&
                (candidateConversation?.hasLiveSnapshot != true ||
                    latest.runtimeSessionViews[runtimeId]?.leafId != candidate.sessionLeafId ||
                    candidate.sessionLeafId != null && candidateGraph?.hasCompleteEntryChain(candidate.sessionLeafId) != true ||
                    candidateConversation?.sourceEpoch != null && latest.appliedSessionState(candidate.runtimeId) == null)
            // ADR-0049 §6.8: changing pages revokes the launch's navigation ownership, not its request.
            detachConfiguredLaunchSelection(latest)
            val selected = latest.stopFollowingLaunch().cancelForegroundSessionSyncs(runtimeId).let {
                if (it.selectedRuntimeId != runtimeId) it.clearInteractionOutcome(it.selectedRuntimeId) else it
            }
            selected.copy(
                sessionActivateTargets = emptyMap(),
                activatedSessionToOpen = null,
                selectedRuntimeId = runtimeId,
                selectedOfflineSessionId = null,
                sessionSyncRequests = if (needsSessionRefresh && runtimeId != null) selected.sessionSyncRequests + runtimeId
                    else selected.sessionSyncRequests,
            )
        }
        // 用户（或被恢复流程）已经选定了去处，恢复逻辑不再介入；同时记下这一处，
        // 供掉线重连/APP 重启后自动回到这里（spec 第 16 行、§14 B7）。
        val pairedDevice = device
        val selectedSummary = runtime
        if (pairedDevice != null) {
            if (runtimeId == null) {
                // 主动退回列表：不要把用户再拽回会话里。
                lastSessionStore.clear(pairing.hostId)
            } else if (selectedSummary == null || !isBotOwnedRuntime(selectedSummary, mutableState.value.botSnapshot)) {
                lastSessionStore.save(pairing.hostId, pairedDevice.deviceId, runtimeId, selectedSummary?.sessionId)
            }
        }
        runtime?.takeIf(RuntimeSummary::sessionGraphSync)?.let { selected ->
            val targetChainComplete = selected.sessionLeafId == null || graph?.hasCompleteEntryChain(selected.sessionLeafId) == true
            Log.i(
                RELOAD_TRACE_TAG,
                "session.open runtimeId=${selected.runtimeId} sessionId=${selected.sessionId} " +
                    "live=${conversation?.hasLiveSnapshot == true} graphComplete=$targetChainComplete " +
                    "connection=${mutableState.value.connection} refresh=$needsSessionRefresh",
            )
            if (pairedDevice != null && needsSessionRefresh) {
                scheduleSessionGraphLoad(pairedDevice, listOf(selected))
            }
        }
    }

    /** Ask the Host for the current Git HEAD; no command is sent to the agent itself. */
    fun refreshWorkingBranch(runtimeId: String) {
        val current = mutableState.value
        val runtime = current.runtimes[runtimeId] ?: return
        if (!current.e2eReady) return
        val requestId = UUID.randomUUID().toString()
        val previous = current.workingBranches[runtimeId]?.takeIf {
            it.cwd == runtime.cwd && it.sessionId == runtime.sessionId
        }
        updateState { state ->
            state.copy(workingBranches = state.workingBranches + (runtimeId to WorkingBranch(
                requestId = requestId,
                sessionId = runtime.sessionId,
                cwd = runtime.cwd,
                branch = previous?.branch,
                commit = previous?.commit,
                loaded = previous?.loaded == true,
            )))
        }
        relay.sendDeviceMessage(buildJsonObject {
            put("type", "runtime.git.request")
            put("protocolVersion", PROTOCOL_VERSION)
            put("runtimeId", runtimeId)
            put("requestId", requestId)
        })
    }

    /** ADR-0124: Ask the Host for sanitized active filenames, git branches, and package manager for voice alignment. */
    fun refreshVoiceWorkspaceContext(runtimeId: String? = null) {
        val current = mutableState.value
        if (!current.e2eReady) return
        val targetId = runtimeId?.trim()?.takeIf { it.isNotEmpty() }
        if (targetId != null && targetId !in current.runtimes) return
        val requestId = connectionRequestId()
        relay.sendDeviceMessage(buildJsonObject {
            put("type", "voice.workspace.request")
            put("protocolVersion", PROTOCOL_VERSION)
            put("requestId", requestId)
            if (targetId != null) put("runtimeId", targetId)
        })
    }

    /** Explicit refresh re-enables synchronization after a recoverable failure. */
    fun refreshRuntime(runtimeId: String? = mutableState.value.selectedRuntimeId, explicitRetry: Boolean = false,
        resumedHistorySession: String? = null): Boolean {
        val id = runtimeId ?: return false
        refreshAgentModel(id, force = explicitRetry)
        if (explicitRetry) updateState { it.retrySessionSync(id) }
        // Deciding whether a refresh is still needed and publishing that decision must be one
        // atomic step, otherwise a loader write landing in between drops the requested refresh.
        var accepted = false
        var refreshed = mutableState.value
        updateState { current ->
            val next = if (resumedHistorySession != null) current.requestResumedHistoryRefresh(id, resumedHistorySession)
                else current.requestRuntimeRefresh(id)
            accepted = next !== current
            if (accepted) refreshed = next
            next
        }
        if (!accepted) return false
        // An accepted interest records demand without bypassing an existing failure.
        if (id in refreshed.sessionSyncFailures || refreshed.conversations[id]?.chatSyncError != null) return true
        val pairedDevice = device ?: return true
        val runtime = refreshed.runtimes[id] ?: return true
        if (refreshed.connection != RelayConnection.ONLINE) return true
        if (runtime.sessionGraphSync) {
            scheduleSessionGraphLoad(pairedDevice, listOf(runtime))
        }
        return true
    }

    /** Branch invalidation shares ownership with snapshot persistence and the regular loader. */
    fun refreshAfterBranchAction(runtimeId: String) {
        scope.launch {
            relayStateLock.withLock {
                updateState { it.requestBranchRefresh(runtimeId) }
                val refreshed = mutableState.value
                val pairedDevice = device ?: return@withLock
                val runtime = refreshed.runtimes[runtimeId] ?: return@withLock
                if (refreshed.connection == RelayConnection.ONLINE && runtimeId in refreshed.sessionSyncRequests) {
                    scheduleSessionGraphLoad(pairedDevice, listOf(runtime))
                }
            }
        }
    }

    /** Opens only an already-cached Session graph as a read-only history view. */
    fun selectOfflineSession(sessionId: String?) {
        lastSessionRestorer.cancel()
        openCachedSession(sessionId)
    }

    private fun openCachedSession(sessionId: String?, restoringLastSession: Boolean = false) {
        closeToolDetail()
        closeChangeViewer()
        val current = mutableState.value
        if (sessionId == null) {
            updateState { it.copy(selectedOfflineSessionId = null) }
            return
        }
        val runtime = current.runtimes.values.firstOrNull { it.sessionId == sessionId }
        if (runtime != null) {
            // The directory can arrive between the restoration decision and opening its cache.
            if (restoringLastSession) selectRuntime(runtime.runtimeId)
            else updateState { it.sessionFailure(sessionId, L10n.tr("此会话正在运行，请从会话列表进入")) }
            return
        }
        if (current.sessions[sessionId]?.hasHistoryCache != true) {
            updateState { it.sessionFailure(sessionId, L10n.tr("该会话没有可用的本地历史缓存")) }
            return
        }
        updateState { latest ->
            detachConfiguredLaunchSelection(latest)
            latest.stopFollowingLaunch().cancelForegroundSessionSyncs(null).copy(
                sessionActivateTargets = emptyMap(),
                activatedSessionToOpen = null,
                selectedRuntimeId = null,
                selectedOfflineSessionId = sessionId,
            )
        }
        val pairedDevice = device ?: return
        scope.launch(Dispatchers.IO) {
            loadCachedSessionGraph(pairedDevice, sessionId)
        }
    }

    private fun registerReadWorker(operationId: String, job: Job) {
        synchronized(historyJobs) { historyJobs[operationId] = job }
        job.invokeOnCompletion {
            synchronized(historyJobs) { if (historyJobs[operationId] === job) historyJobs.remove(operationId) }
        }
        // Close the gap when invalidation preceded execution-handle registration.
        if (!mutableState.value.ownsHistoryRead(operationId)) job.cancel()
    }

    fun loadOlderHistory(runtimeId: String? = mutableState.value.selectedRuntimeId): HistoryReadAcceptance {
        runtimeId?.let(::cancelAutomaticHistoryReads)
        return loadOlderHistory(runtimeId, null)
    }

    internal fun loadChatHistory(owner: ChatPresentationIdentity, deviceId: String?, retrying: Boolean,
                                 isActiveHost: () -> Boolean): HistoryReadAcceptance {
        val admitted: (RemoteState) -> Boolean = { state ->
            isActiveHost() && state.ownsChatHistoryGesture(owner, deviceId) &&
                (retrying || state.historyReadForWindow(owner.runtime)?.phase != SessionReadPhase.FAILED)
        }
        if (!admitted(mutableState.value)) return HistoryReadAcceptance()
        cancelAutomaticHistoryReads(owner.runtime)
        return loadOlderHistory(owner.runtime, null, admitted)
    }

    private fun loadOlderHistory(runtimeId: String?, automatic: SessionHistoryPrefetch?,
                                 admission: (RemoteState) -> Boolean = { true }): HistoryReadAcceptance {
        val key = runtimeId ?: return HistoryReadAcceptance(rejection = L10n.tr("没有选中的历史窗口"))
        val pairedDevice = device ?: return HistoryReadAcceptance(rejection = L10n.tr("设备尚未配对"))
        if (automatic != null && !automatic.canContinue) return HistoryReadAcceptance()
        val skipHiddenTools = automatic == null && !AppChatPreferences.showToolOutput
        val operationId = UUID.randomUUID().toString()
        var acceptance = HistoryReadAcceptance()
        updateState { state ->
            if (admission(state)) state.beginHistoryRead(key, operationId, automatic, skipHiddenTools = skipHiddenTools)
                .also { acceptance = it.acceptance }.state
            else state.also { acceptance = HistoryReadAcceptance() }
        }
        if (acceptance.operationId == null || acceptance.merged) return acceptance
        val operation = mutableState.value.historyReads[operationId] ?: return acceptance
        if (automatic != null) synchronized(automaticHistoryLock) { automaticHistoryProgress[automatic.scopeId] = automatic }
        launchHistoryReadWorker(pairedDevice, key, operation, automatic, paceBeforeHopMs = 0L)
        return acceptance
    }

    private fun launchHistoryReadWorker(
        pairedDevice: DeviceCredential,
        key: String,
        initialOperation: HistoryReadOperation,
        automatic: SessionHistoryPrefetch?,
        paceBeforeHopMs: Long,
    ) {
        val operationId = initialOperation.operationId
        val kind = mutableState.value.runtimes[key]?.agentKind ?: mutableState.value.sessions[initialOperation.sessionId]?.agentKind
        val cacheId = mutableState.value.runtimes[key]?.codexCatalogId ?: initialOperation.sessionId
        val probe = HistoryLoadProbe.start(kind ?: "offline", initialOperation.sessionId, initialOperation.beforeEntryId, "history",
            leafId = initialOperation.leafId, cacheEpoch = initialOperation.cacheEpoch)
        // Registration precedes execution, so even an immediately completed cache read has an owner.
        val job = scope.launch(Dispatchers.IO, start = CoroutineStart.LAZY) {
            var handedOffToRemote = false
            try {
                probe?.mark("worker_started")
                if (paceBeforeHopMs > 0L) delay(paceBeforeHopMs)
                currentCoroutineContext().ensureActive()
                val snapshotAfterPace = mutableState.value
                val opAfterPace = snapshotAfterPace.historyReads[operationId]
                if (device != pairedDevice || opAfterPace == null || !opAfterPace.phase.active ||
                    !snapshotAfterPace.ownsHistoryRead(operationId)) {
                    if (opAfterPace?.phase?.active == true) updateState { it.reconcileHistoryReads() }
                    return@launch
                }
                if (key in snapshotAfterPace.sessionSyncRequests) {
                    updateState { it.finishHistoryRead(operationId, HistoryReadPhase.SUPERSEDED) }
                    return@launch
                }
                if (opAfterPace.phase == HistoryReadPhase.WAITING && AppChatPreferences.showToolOutput) {
                    updateState { it.finishHistoryRead(operationId, HistoryReadPhase.SUCCEEDED) }
                    return@launch
                }
                if (opAfterPace.phase == HistoryReadPhase.WAITING) {
                    updateState { it.resumeWaitingHistoryRead(operationId) }
                }
                while (true) {
                    currentCoroutineContext().ensureActive()
                    val currentOp = mutableState.value.historyReads[operationId]
                    if (device != pairedDevice || currentOp == null || !mutableState.value.ownsHistoryRead(operationId) ||
                        currentOp.phase != HistoryReadPhase.LOCAL) break
                    if (prepareSessionCache(pairedDevice, currentOp.sessionId, kind, cacheId.takeIf { it != currentOp.sessionId })) return@launch
                    currentCoroutineContext().ensureActive()
                    probe?.mark("cache_read_begin")
                    val (page, cacheEpoch) = synchronized(sessionGraphStore) {
                        sessionGraphStore.readBranch(pairedDevice, cacheId,
                            leafId = currentOp.leafId, beforeEntryId = currentOp.beforeEntryId,
                            maxEntries = automatic?.nextMaxEntries ?: historyPageSize) to
                            sessionGraphStore.cacheEpoch(pairedDevice, cacheId)
                    }
                    currentCoroutineContext().ensureActive()
                    probe?.mark("cache_read_end", "entries=${page.entries.size} status=${page.status}")
                    var appliedPhase: HistoryReadPhase? = null
                    updateState { state ->
                        var next = if (device == pairedDevice) state.applyLocalHistoryRead(operationId, page, cacheEpoch) else state
                        appliedPhase = next.historyReads[operationId]?.phase
                        if (automatic != null && appliedPhase in setOf(HistoryReadPhase.SUCCEEDED, HistoryReadPhase.END_REACHED)) {
                            next = next.recordPrefetchCachePage(operationId, page.entries.size)
                        }
                        next
                    }
                    when (appliedPhase) {
                        HistoryReadPhase.SUCCEEDED -> probe?.mark("local_completed")
                        HistoryReadPhase.END_REACHED -> probe?.mark("local_exhausted")
                        else -> Unit
                    }
                    if (appliedPhase == HistoryReadPhase.WAITING) {
                        if (key in mutableState.value.sessionSyncRequests) {
                            updateState { it.finishHistoryRead(operationId, HistoryReadPhase.SUPERSEDED) }
                            return@launch
                        }
                        if (AppChatPreferences.showToolOutput) {
                            updateState { it.finishHistoryRead(operationId, HistoryReadPhase.SUCCEEDED) }
                            return@launch
                        }
                        probe?.mark("local_hidden_tools_continue")
                        kotlinx.coroutines.yield()
                        if (key in mutableState.value.sessionSyncRequests) {
                            updateState { it.finishHistoryRead(operationId, HistoryReadPhase.SUPERSEDED) }
                            return@launch
                        }
                        if (AppChatPreferences.showToolOutput) {
                            updateState { it.finishHistoryRead(operationId, HistoryReadPhase.SUCCEEDED) }
                            return@launch
                        }
                        updateState { it.resumeWaitingHistoryRead(operationId) }
                        continue
                    }
                    if (!mutableState.value.ownsHistoryRead(operationId)) {
                        if (automatic != null && appliedPhase in setOf(HistoryReadPhase.SUCCEEDED, HistoryReadPhase.END_REACHED)) {
                            val progress = mutableState.value.sessionReads[operationId]?.historyPrefetch?.copy(
                                beforeEntryId = page.entries.firstOrNull()?.entryId ?: automatic.beforeEntryId,
                                paused = !page.hasOlder || page.entries.isEmpty())
                            if (progress != null) {
                                synchronized(automaticHistoryLock) { automaticHistoryProgress[progress.scopeId] = progress }
                                mutableState.value.runtimes[key]?.let { startAutomaticHistoryPrefetch(it, progress) }
                            }
                        }
                        return@launch
                    }
                    break
                }
                if (!mutableState.value.ownsHistoryRead(operationId)) return@launch
                relayStateLock.withLock {
                    val latestOp = mutableState.value.historyReads[operationId]
                    if (latestOp == null || !mutableState.value.ownsHistoryRead(operationId) ||
                        latestOp.phase != HistoryReadPhase.LOCAL) return@withLock
                    val runtime = mutableState.value.runtimes[key]
                    if (runtime == null || mutableState.value.connection != RelayConnection.ONLINE || !mutableState.value.e2eReady) {
                        updateState { if (automatic == null) it.finishHistoryRead(operationId, HistoryReadPhase.FAILED, L10n.tr("本地历史存在缺口，请连接后重试"))
                            else it.finishHistoryRead(operationId, HistoryReadPhase.CANCELLED) }
                    } else {
                        probe?.mark("remote_requested")
                        requestHistoryRange(pairedDevice, runtime, latestOp)
                        handedOffToRemote = mutableState.value.historyReads[operationId]?.phase == HistoryReadPhase.REMOTE
                    }
                }
            } catch (error: CancellationException) {
                updateState { it.finishHistoryRead(operationId, HistoryReadPhase.CANCELLED) }
                throw error
            } catch (error: Exception) {
                probe?.mark("cache_read_error", "type=${error::class.simpleName}")
                updateState { if (automatic == null) it.finishHistoryRead(operationId, HistoryReadPhase.FAILED, L10n.tr("历史缓存读取失败：{0}", error.message))
                    else it.finishHistoryRead(operationId, HistoryReadPhase.CANCELLED) }
            } finally {
                // A transferred page is owned by its REMOTE phase, not this local worker.
                updateState { state ->
                    val phase = state.historyReads[operationId]?.phase
                    if (!handedOffToRemote && (phase == HistoryReadPhase.LOCAL || phase == HistoryReadPhase.WAITING))
                        state.finishHistoryRead(operationId, HistoryReadPhase.CANCELLED)
                    else state
                }
            }
        }
        registerReadWorker(operationId, job)
        job.invokeOnCompletion { cause ->
            probe?.mark("worker_finished", "result=${if (cause == null) "returned" else "cancelled_or_failed"}")
        }
        job.start()
    }

    private fun automaticHistoryScope(runtime: RuntimeSummary): String? {
        val state = mutableState.value
        val session = runtime.sessionId ?: return null
        return listOf(state.hostId ?: "", state.deviceId ?: "", runtime.runtimeId, session,
            (state.sessionBranchGenerations[runtime.runtimeId] ?: 0).toString(), state.sessionGraphs[state.sessionGraphKey(runtime.runtimeId, session)]?.cacheEpoch ?: "",
            state.sessionHistory[runtime.runtimeId]?.oldestEntryId ?: "").joinToString("\u0000")
    }

    private fun startAutomaticHistoryPrefetch(runtime: RuntimeSummary, continued: SessionHistoryPrefetch? = null) {
        val state = mutableState.value
        if (visibleHistoryRuntimeId != runtime.runtimeId || !historyWindowSupported || !shouldConnect || state.connection != RelayConnection.ONLINE || !state.e2eReady ||
            state.selectedRuntimeId != runtime.runtimeId || state.selectedOfflineSessionId != null ||
            !historyInterest.confirms("${runtime.runtimeId}\u0000${runtime.sessionId}") ||
            runtime.runtimeId in state.sessionSyncRequests ||
            state.sessionHistory[runtime.runtimeId]?.hasOlder != true) return
        val scopeId = automaticHistoryScope(runtime) ?: return
        if (continued != null && continued.scopeId != scopeId) return
        if (state.sessionSyncCommands.values.any { it.runtimeId == runtime.runtimeId } ||
            state.sessionReads.values.any { it.historyKey == runtime.runtimeId && it.phase.active &&
                it.kind in setOf(SessionReadKind.HISTORY, SessionReadKind.PREFETCH) }) return
        val progress = synchronized(automaticHistoryLock) {
            continued ?: state.sessionReads.values.lastOrNull { it.historyPrefetch?.scopeId == scopeId &&
                it.phase in setOf(SessionReadPhase.FAILED, SessionReadPhase.CANCELLED) }?.historyPrefetch?.takeIf { it.paused }
                ?: automaticHistoryProgress[scopeId] ?: SessionHistoryPrefetch(scopeId,
                state.sessionHistory[runtime.runtimeId]?.leafId ?: runtime.sessionLeafId,
                beforeEntryId = state.sessionHistory[runtime.runtimeId]?.oldestEntryId)
        }
        if (progress.canContinue) loadOlderHistory(runtime.runtimeId, progress)
    }

    private fun cancelAutomaticHistoryReads(runtimeId: String) {
        updateState { state ->
            val operations = state.sessionReads.values.filter { it.historyKey == runtimeId &&
                it.kind == SessionReadKind.PREFETCH && it.phase.active }.map { it.operationId }.toSet()
            val ids = state.sessionSyncCommands.filterValues { it.historyOperationId in operations }.keys
            val stopped = operations.fold(state) { next, id ->
                val task = state.sessionSyncCommands.values.firstOrNull { it.historyOperationId == id }
                val spent = next.spendPrefetchAttempts(id, task?.attempts ?: 0)
                spent.sessionReads[id]?.historyPrefetch?.let { budget ->
                    synchronized(automaticHistoryLock) { automaticHistoryProgress[budget.scopeId] = budget }
                }
                spent.finishHistoryRead(id, SessionReadPhase.CANCELLED)
            }
            stopped.copy(sessionSyncCommands = stopped.sessionSyncCommands - ids, pendingCommands = stopped.pendingCommands - ids)
        }
    }

    fun setHistoryWindowVisible(runtimeId: String, visible: Boolean) {
        if (visible) {
            visibleHistoryRuntimeId = runtimeId
        } else if (visibleHistoryRuntimeId == runtimeId) {
            visibleHistoryRuntimeId = null
            cancelAutomaticHistoryReads(runtimeId)
        }
        sendHistoryInterest()
    }

    private fun sendHistoryInterest() {
        val state = mutableState.value
        if (!historyWindowSupported || !state.e2eReady) return
        val runtime = visibleHistoryRuntimeId?.takeIf { it == state.selectedRuntimeId }?.let { state.runtimes[it] }
            ?.takeIf { it.sessionId != null }
        val target = runtime?.let { "${it.runtimeId}\u0000${it.sessionId}" } ?: "closed"
        historyInterest.publish(target, System.currentTimeMillis()) { requestId ->
            relay.sendDeviceMessage(buildJsonObject {
                put("type", "session.history.interest"); put("protocolVersion", PROTOCOL_VERSION)
                put("requestId", requestId)
                put("runtimeId", runtime?.runtimeId?.let(::JsonPrimitive) ?: kotlinx.serialization.json.JsonNull)
                put("sessionId", runtime?.sessionId?.let(::JsonPrimitive) ?: kotlinx.serialization.json.JsonNull)
            })
        }
    }

    private fun requestHistoryRange(
        pairedDevice: DeviceCredential,
        runtime: RuntimeSummary,
        operation: HistoryReadOperation,
    ) {
        if (!mutableState.value.ownsHistoryRead(operation.operationId)) return
        val pending = PendingSessionSync(
            runtime.runtimeId, operation.sessionId, UUID.randomUUID().toString(), range = "history",
            targetLeafId = operation.leafId, beforeEntryId = operation.beforeEntryId, viewLeafId = operation.leafId,
            branchGeneration = operation.branchGeneration, connectionGeneration = generation,
            historyOperationId = operation.operationId, historyPrefetch = operation.historyPrefetch,
        )
        sendSessionSync(pairedDevice, newSessionSyncCommandId(), pending)
        updateState { state -> if (state.historyReads[operation.operationId]?.phase == HistoryReadPhase.LOCAL)
            state.finishHistoryRead(operation.operationId, HistoryReadPhase.FAILED, L10n.tr("历史请求未能加入同步队列，请重试")) else state }
    }
    private fun sendSessionSync(pairedDevice: DeviceCredential, commandId: String, pending: PendingSessionSync) {
        sendHistoryInterest()
        val runtime = mutableState.value.runtimes[pending.runtimeId]
        val agentKind = runtime?.agentKind
            ?: mutableState.value.sessions[pending.sessionId]?.agentKind
        if (prepareSessionCache(pairedDevice, pending.sessionId, agentKind, runtime?.codexCatalogId)) return
        val operationId = pending.historyOperationId ?: UUID.randomUUID().toString()
        updateState { current ->
            if (device != pairedDevice || !shouldConnect || pending.connectionGeneration != generation ||
                current.runtimes[pending.runtimeId]?.sessionId != pending.sessionId ||
                pending.branchGeneration != (current.sessionBranchGenerations[pending.runtimeId] ?: 0)) current
            else {
                val started = if (pending.historyOperationId != null) SessionReadStart(current, SessionReadAcceptance(operationId))
                    else current.beginSessionRead(pending.runtimeId,
                        if (pending.range == "preview") SessionReadKind.SOURCE else SessionReadKind.CATCHUP,
                        operationId, pending.targetLeafId,
                        demandGeneration = pending.demandGeneration ?: (current.sessionSyncDemandGenerations[pending.runtimeId] ?: 0L))
                val id = started.acceptance.operationId
                if (id == null) started.state else started.state.queueSessionSync(commandId, pending.copy(
                    historyOperationId = id,
                    demandGeneration = pending.demandGeneration ?: (current.sessionSyncDemandGenerations[pending.runtimeId] ?: 0),
                ))
            }
        }
        runSessionSyncScheduler()
    }
    private fun launchFirstSessionPage(pairedDevice: DeviceCredential, runtime: RuntimeSummary, operationId: String) {
        val job = scope.launch(Dispatchers.IO, start = CoroutineStart.LAZY) {
            try {
                currentCoroutineContext().ensureActive()
                val loaded = loadLocalGraphForRuntime(pairedDevice, runtime)
                val hasLocal = loaded != null || hasAnyLocalSessionData(pairedDevice, runtime.directorySessionId)
                currentCoroutineContext().ensureActive()
                updateState { current ->
                    if (device != pairedDevice) current
                    else when (firstPageOutcome(loaded, hasLocal)) {
                        FirstPageOutcome.LOADED -> current.applyFirstSessionPage(operationId, loaded!!)
                        // 新会话没有本地缓存：交给源端首屏，不在对话窗口顶部挂错误。
                        FirstPageOutcome.NO_LOCAL_CACHE -> current.finishHistoryRead(operationId, SessionReadPhase.SUPERSEDED)
                        FirstPageOutcome.GAP -> current.finishHistoryRead(
                            operationId, SessionReadPhase.FAILED, L10n.tr("本地首屏存在缺口，等待源端恢复"),
                        )
                    }
                }
                if (mutableState.value.sessionReads[operationId]?.phase == SessionReadPhase.SUCCEEDED) {
                    startAutomaticHistoryPrefetch(runtime)
                }
            } catch (error: CancellationException) {
                updateState { it.finishHistoryRead(operationId, SessionReadPhase.CANCELLED) }
                throw error
            } catch (error: Exception) {
                failLocalSessionRead(operationId, error)
            } finally {
                updateState { state -> if (state.sessionReads[operationId]?.phase == SessionReadPhase.LOCAL)
                    state.finishHistoryRead(operationId, SessionReadPhase.CANCELLED) else state }
            }
        }
        registerReadWorker(operationId, job)
        job.start()
    }

    private fun failLocalSessionRead(operationId: String, error: Exception) {
        updateState { it.failLocalSessionRead(operationId, L10n.tr("本地会话读取失败：{0}", error.message ?: L10n.tr("未知错误"))) }
    }

    private fun reportSessionLoadFailure(runtimeId: String, error: Throwable) {
        updateState { current ->
            val operation = current.sessionReads.values.lastOrNull { it.historyKey == runtimeId && it.phase.active &&
                it.kind in setOf(SessionReadKind.FIRST_PAGE, SessionReadKind.CATCHUP) }
            val started = if (operation != null) SessionReadStart(current, SessionReadAcceptance(operation.operationId))
                else current.beginSessionRead(runtimeId, if (current.selectedRuntimeId == runtimeId) SessionReadKind.FIRST_PAGE
                    else SessionReadKind.CATCHUP, UUID.randomUUID().toString())
            started.acceptance.operationId?.let { started.state.failLocalSessionRead(it,
                L10n.tr("本地会话读取失败：{0}", error.message ?: L10n.tr("未知错误"))) } ?: started.state
        }
    }
    /** 草稿归属的 Runtime：启动期间是占位 Runtime（ADR-0049 §6.8）。 */
    private fun draftRuntime(runtimeId: String): RuntimeSummary? = mutableState.value.let { state ->
        state.runtimes[runtimeId] ?: state.launching?.takeIf { it.placeholder == runtimeId }?.runtime()
            ?: resolveEffectiveBotRuntime(state.runtimes, state.botSnapshot)?.takeIf { it.runtimeId == runtimeId }
    }

    fun loadDraft(runtimeId: String): String {
        val pairedDevice = device ?: return ""
        val runtime = draftRuntime(runtimeId) ?: return ""
        return draftStore.load(pairedDevice, runtime)
    }

    fun saveDraft(runtimeId: String, value: String) {
        val pairedDevice = device ?: return
        val runtime = draftRuntime(runtimeId) ?: return
        draftStore.save(pairedDevice, runtime, value)
    }

    fun clearDraft(runtimeId: String) {
        saveDraft(runtimeId, "")
    }

    fun setComposerError(runtimeId: String, message: String) {
        updateState { it.composerFailure(runtimeId, message) }
    }

    fun clearComposerError(runtimeId: String) {
        updateState { state ->
            val current = state.conversations[runtimeId]
            if (current?.operationError == null) state
            else state.copy(conversations = state.conversations + (runtimeId to current.copy(operationError = null)))
        }
    }

    /**
     * 发一条消息。
     *
     * [attachments] 是**已经传完**的附件在电脑上的绝对路径。还没传完的留在 composer 上，
     * 不允许随消息发出——否则 agent 会拿到一个不存在的路径。
     */
    /** Validate before session.activate as well as normal sends, so invalid first input stays local. */
    internal fun validateMessageInput(text: String, newSession: Boolean = false): Boolean {
        val failure = userMessageInputError(text)
        if (failure != null || newSession) updateState { it.composerFailure(if (newSession) null else it.selectedRuntimeId, failure.orEmpty()) }
        return text.isNotBlank() && failure == null
    }

    internal fun sendFirstSessionMessage(kind: String, cwd: String, text: String, expectedHost: String?): FirstSessionSubmission? =
        synchronized(stateWriterLock) {
            if (!mutableState.value.allowsAgentSource(kind) || kind == "openclaw" && !mutableState.value.canLaunchOpenClaw() || kind == AGY_KIND && !mutableState.value.canLaunchAgy() || kind == AGY_DESKTOP_KIND && !mutableState.value.canLaunchAgyDesktop() || kind == GEMINI_WEB_KIND && !mutableState.value.canLaunchGeminiWeb()) return@synchronized null
            if (!mutableState.value.supportsSessionConfiguration(kind)) updateState { it.copy(sessionConfiguration =
                it.sessionConfiguration.copy(agentKind = kind, cwd = cwd)) }
            // S49 / SC70: an empty first message launches without a send operation.
            if (text.isBlank()) return@synchronized if (createSession(kind, cwd, expectedHost)) FirstSessionSubmission(null) else null
            if (!validateMessageInput(text, newSession = true)) return@synchronized null
            // One local transaction owns both slots; another state writer cannot consume the send slot after launch.
            if (!mutableState.value.ledger.hasCapacity(2)) {
                updateState { it.composerFailure(null, L10n.tr("待发送的消息过多，请稍后重试")) }
                return@synchronized null
            }
            if (mutableState.value.supportsSessionConfiguration(kind)) {
                if (!validateNewSessionTarget(expectedHost)) return@synchronized null
                return@synchronized createConfiguredSession(kind, cwd, spawnMode = "headless".takeIf { kind == AGY_DESKTOP_KIND || kind == GEMINI_WEB_KIND }, firstMessage = text)
            }
            if (!createSession(kind, cwd, expectedHost)) return@synchronized null
            FirstSessionSubmission(sendMessage(text))
        }

    fun sendMessage(text: String, delivery: String? = null, attachments: List<String> = emptyList(), uploadTaskIds: List<String> = emptyList()): String? {
        val current = mutableState.value
        val runtimeId = current.selectedRuntimeId ?: return null
        val selectedKind = current.runtimes[runtimeId]?.agentKind ?: current.launchPage?.target?.get("agentKind")
        if (isKimiCode(selectedKind, runtimeId) &&
            (!current.supportsKimiCode(selectedKind, runtimeId) || delivery != null || attachments.isNotEmpty() || uploadTaskIds.isNotEmpty() || current.runtimes[runtimeId]?.status == "running")) return null
        if ((current.runtimes[runtimeId]?.agentKind == "openclaw" || runtimeId.startsWith("openclaw:")) && (!current.openClawNegotiated || delivery != null || attachments.isNotEmpty() || uploadTaskIds.isNotEmpty() || current.runtimes[runtimeId]?.status == "running")) return null
        // 只剩附件没正文时也得发出：协议要求 text 非空，而用户确实想把这个文件交给 Pi。
        val attachmentCount = maxOf(attachments.size, uploadTaskIds.size)
        val trimmed = text.trim().ifBlank { if (attachmentCount == 0) "" else L10n.tr("已发送 {0} 个附件", attachmentCount) }
        if (trimmed.isBlank()) return null
        if (!validateMessageInput(trimmed)) return null
        // ADR-0049 §6.2：附件没传完或同会话还有等待中的前一条，就先在本机创建、排在后面，轮到时再写入通道。
        val state = mutableState.value
        val uploads = uploadTaskIds.mapNotNull { state.uploads[it] }
        if (uploads.size != uploadTaskIds.size || uploads.any { it.status == "failed" || it.status == "cancelled" }) return null
        val pending = uploads.filter { it.status != "completed" || it.remotePath == null }
        val launch = state.launchPage?.takeIf { it.failure == null && !it.endingWait }
        val sessionId = state.runtimes[runtimeId]?.sessionId ?: launch?.let { it.resumed ?: it.placeholder }
        // 启动中发送的消息等“会话启动”（ADR-0049 §6.8）。
        val configs = OperationKinds.activeConfigOps(state.ledger, runtimeId) +
            listOfNotNull(launch?.let { state.ledger.operation(it.requestId) }?.takeIf { !it.phase.isSettled })
        if (sessionId != null && (pending.isNotEmpty() || configs.isNotEmpty() || state.ledger.blocks(OperationKinds.sendGroup(state.runtimes[runtimeId]?.directorySessionId ?: sessionId)))) {
            return sendWhenReady(runtimeId, sessionId, trimmed, delivery, uploadTaskIds, pending, configs)
        }
        return sendUserMessage(runtimeId, trimmed, delivery, attachments + uploads.mapNotNull(UploadTask::remotePath).filter { it !in attachments })
    }

    private fun sendWhenReady(runtimeId: String, sessionId: String, text: String, delivery: String?,
                              uploadIds: List<String>, pending: List<UploadTask>,
                              configs: List<LedgerOperation<LedgerPayload>> = emptyList(),
                              messageId: String = UUID.randomUUID().toString(), commandId: String = UUID.randomUUID().toString()): String? {
        var created = false
        updateState { state ->
            val (next, creation) = state.createWaitingSend(commandId, messageId, runtimeId, sessionId, text, delivery, uploadIds, pending,
                System.currentTimeMillis(), configs)
            created = creation is LedgerCreation.Created
            next
        }
        if (!created) {
            updateState { it.composerFailure(runtimeId, L10n.tr("待发送的消息过多，请稍后重试")) }
            return null
        }
        val pairedDevice = device
        val runtime = mutableState.value.runtimes[runtimeId]
        if (pairedDevice != null && runtime != null && configuredLaunchJournal.launchIdForFirstMessage(messageId) == null)
            draftStore.saveWaiting(pairedDevice, runtime, messageId, text)
        flushReadySends()
        return commandId
    }

    /** 轮到写入通道的等待消息依次写入；写入后账本记录交给 outbox（ADR-0049 §6.2）。 */
    private fun flushReadySends() {
        sendFlushRequested.set(true)
        while (sendFlushRequested.get() && flushingSends.compareAndSet(false, true)) {
            try {
                sendFlushRequested.set(false)
                drainReadySends()
            } finally { flushingSends.set(false) }
        }
    }

    private fun drainReadySends() {
        while (true) {
            val state = mutableState.value
            if (!state.e2eReady) return
            val (op, send, target) = state.readySends().firstNotNullOfOrNull { op ->
                val payload = op.payload as LedgerPayload.Send
                val session = state.launchSessions[payload.sessionId] ?: payload.sessionId
                val runtime = state.runtimes[payload.runtimeId]?.takeIf { it.sessionId == session }
                    ?: state.runtimeForLaunch(payload.sessionId, session) ?: return@firstNotNullOfOrNull null
                val send = state.pendingSends[payload.messageId]?.takeIf {
                    it.sessionId == session && (it.runtimeId == payload.runtimeId || it.runtimeId == runtime.runtimeId)
                } ?: return@firstNotNullOfOrNull null
                val paths = send.uploadIds.mapNotNull { id -> state.uploads[id]?.takeIf { it.status == "completed" }?.remotePath }
                if (paths.size != send.uploadIds.size) null else Triple(op, send, paths to runtime.runtimeId)
            } ?: return
            val (paths, runtimeId) = target
            if (relay.sendUserMessage(runtimeId, send.text, send.messageId, send.delivery, paths, op.opId) == null) return
            draftStore.removeWaiting(send.messageId)
            updateState { it.waitingWritten(op.opId, send.messageId, runtimeId, paths, System.currentTimeMillis()) }
        }
    }

    /**
     * ADR-0049：写入加密通道后立即显示本地行；源端带回同一身份时由权威行替换。
     * 后端分配的 id 各不相同，对账只认 `messageId` / `clientMessageId`，不按正文猜。
     */
    private fun sendUserMessage(runtimeId: String, text: String, delivery: String?, attachments: List<String>): String? {
        val sessionId = mutableState.value.runtimes[runtimeId]?.sessionId
        if (sessionId == null) {
            updateState { it.composerFailure(it.selectedRuntimeId, L10n.tr("会话尚未就绪，请稍后重试")) }
            return null
        }
        val messageId = UUID.randomUUID().toString()
        val commandId = relay.sendUserMessage(runtimeId, text, messageId, delivery, attachments)
        trackCommand(commandId, runtimeId, L10n.tr("消息未发送：当前离线"))
        if (commandId == null) return null
        updateState { state ->
            val anchor = state.conversations[runtimeId]?.messages?.lastOrNull()?.messageId
            state.copy(pendingSends = state.pendingSends + (messageId to PendingSend(messageId, commandId, sessionId, text,
                attachments, delivery, System.currentTimeMillis(), anchor, runtimeId = runtimeId)))
        }
        return commandId
    }

    /** 失败行重新发送：用新的 messageId，空闲直发不会被各后端当成同一条消息去重。 */
    fun resendPendingSend(messageId: String): String? {
        val state = mutableState.value
        val runtimeId = state.selectedRuntimeId ?: return null
        val runtime = state.runtimes[runtimeId] ?: return null
        val send = state.pendingSends[messageId]?.takeIf {
            it.sessionId == runtime.sessionId && it.runtimeId == runtime.runtimeId && it.state is PendingSendState.Failed
        } ?: return null
        if (!state.e2eReady) return null
        // Slash 产生的消息：再次执行同一命令，新的身份（L6）。
        send.slashName?.let { name ->
            updateState { it.copy(pendingSends = it.pendingSends - messageId) }
            return executeSlashCommand(name, send.slashArgs.orEmpty())
                ?: run { updateState { it.copy(pendingSends = it.pendingSends + (messageId to send)) }; null }
        }
        // 附件没传成的失败：从原文件重新上传，作为一条新的等待消息（L6：新操作、新身份）。
        if (send.uploadIds.isNotEmpty() && send.attachments.isEmpty()) return resendAfterUpload(runtimeId, send)
        // Match runtime capabilities on resend: Claude supports steer only when steerSupported == true.
        val delivery = when {
            runtime.status == "idle" -> null
            send.delivery == "steer" && (runtime.agentKind != "claude" || runtime.steerSupported == true) -> "steer"
            else -> "followUp"
        }
        val commandId = sendUserMessage(runtimeId, send.text, delivery, send.attachments) ?: return null
        clearConfiguredFirstMessage(messageId)
        updateState { it.copy(pendingSends = it.pendingSends - messageId) }
        return commandId
    }

    /** 放回输入框：删除本地行并交回正文；附件路径已在电脑上，只能随正文说明。 */
    fun restorePendingSend(messageId: String): String? {
        var restored: PendingSend? = null
        updateState { state ->
            val send = state.pendingSends[messageId]?.takeIf { it.state is PendingSendState.Failed || it.state == PendingSendState.Unconfirmed }
                ?: return@updateState state
            configuredLaunchJournal.forgetFirstMessages(setOf(messageId))
            restored = send
            state.copy(pendingSends = state.pendingSends - messageId)
        }
        val send = restored ?: return null
        clearConfiguredFirstMessage(messageId, restoring = true)
        draftStore.removeWaiting(messageId)
        // 附件没传成：正文回到输入框，附件由调用方重新挂回输入框（uploadsOf）。
        if (send.uploadIds.isNotEmpty() && send.attachments.isEmpty()) return send.text
        return if (send.attachments.isEmpty()) send.text else send.text + "\n\n附件路径：\n" + send.attachments.joinToString("\n")
    }

    private fun resendAfterUpload(runtimeId: String, send: PendingSend): String? {
        val sources = send.uploadIds.mapNotNull { mutableState.value.uploads[it] }
        if (sources.size != send.uploadIds.size) return null
        updateState { it.copy(pendingSends = it.pendingSends - send.messageId) }
        draftStore.removeWaiting(send.messageId)
        val requeued = mutableListOf<String>()
        sources.forEach { task ->
            if (task.status == "completed") requeued += task.taskId
            else queueUpload(Uri.parse(task.sourceUri), runtimeId) { id ->
                synchronized(requeued) {
                    requeued += id
                    if (requeued.size == sources.size) sendMessage(send.text, send.delivery, uploadTaskIds = requeued.toList())
                }
            }
        }
        if (requeued.size == sources.size) return sendMessage(send.text, send.delivery, uploadTaskIds = requeued.toList())
        return send.commandId
    }

    /** 等待消息转失败后，放回输入框时要一起挂回的上传任务。 */
    fun uploadsOf(messageId: String): List<String> = mutableState.value.pendingSends[messageId]?.uploadIds.orEmpty()

    private fun clearConfiguredFirstMessage(messageId: String, restoring: Boolean = false) {
        configuredLaunchJournal.forgetFirstMessages(setOf(messageId))
        if (restoring) return
        val id = configuredLaunchJournal.launchIdForFirstMessage(messageId) ?: return
        if (configuredLaunchJournal.update(id) { current ->
            if (current["firstMessageId"]?.jsonPrimitive?.contentOrNull != messageId) current
            else JsonObject(current - setOf("firstMessage", "firstMessageId", "firstCommandId"))
        } != null) updateState { it }
    }

    fun discardPendingSend(messageId: String) {
        clearConfiguredFirstMessage(messageId)
        draftStore.removeWaiting(messageId)
        updateState { state ->
            val send = state.pendingSends[messageId] ?: return@updateState state
            if (send.state is PendingSendState.Failed || send.state == PendingSendState.Unconfirmed)
                state.copy(pendingSends = state.pendingSends - messageId) else state
        }
    }

    /**
     * 已经把文件交给 Pi 之后清掉 composer 上的附件：任务本身还留在上传列表里（可查进度/删记录）。
     */
    fun detachUploads(taskIds: Set<String>) {
        if (taskIds.isEmpty()) return
        updateState { state ->
            val waitingIds = state.pendingSends.values
                .filter { it.state is PendingSendState.Waiting }
                .flatMapTo(linkedSetOf()) { it.uploadIds }
            state.copy(uploads = state.uploads - (taskIds - waitingIds))
        }
    }

    /**
     * 会话输入栏的附件关联，按会话记在 ViewModel 上而不是 Compose 的 remember 里：
     * 退出会话窗口再回来，chip 要原样恢复——上传任务本身不因退出窗口取消，入口也不该消失。
     * 进程级生命周期：App 被杀后任务由持久层标记 paused，重新选文件即续传。
     */
    private val composerAttachments = mutableMapOf<String, MutableSet<String>>()
    private val flushingSends = AtomicBoolean(false)
    private val sendFlushRequested = AtomicBoolean(false)
    private var resubmittingConfig = false

    fun attachedTaskIds(sessionKey: String): Set<String> =
        composerAttachments[sessionKey]?.toSet() ?: emptySet()

    fun setAttachedTaskIds(sessionKey: String, taskIds: Set<String>) {
        if (taskIds.isEmpty()) composerAttachments.remove(sessionKey)
        else composerAttachments[sessionKey] = taskIds.toMutableSet()
    }

    fun executeSlashCommand(name: String, args: String): String? {
        // Quit must use the scoped close plan; an ordinary slash send cannot consume confirmation.
        if (name == "quit" || name == RUNTIME_CLOSE_CAPABILITY || name == RUNTIME_VIEW_CLOSE_CAPABILITY) return null
        val runtimeId = mutableState.value.selectedRuntimeId
        if (runtimeId == null) {
            Log.i(RELOAD_TRACE_TAG, "ui.slash.rejected name=$name reason=no_runtime")
            return null
        }
        Log.i(RELOAD_TRACE_TAG, "ui.slash.requested name=$name runtimeId=$runtimeId argsLength=${args.length}")
        val command = mutableState.value.capabilities[runtimeId]?.commands?.find { it.name == name }
        if (command == null) {
            // 词表缺失才重新核对。领域暂时 unknown 但词表已缓存时仍然发送：
            // 否则一次来源抖动会让所有斜杠命令在接下来十几秒内全部「发不出去」。
            refreshAgentModel(runtimeId, force = true)
            Log.i(RELOAD_TRACE_TAG, "ui.slash.rejected name=$name reason=command_not_available")
            updateState { it.composerFailure(it.selectedRuntimeId, L10n.tr("电脑尚未核对可用命令，请稍后重试")) }
            return null
        }
        val normalizedArgs = args.trim()
        if (command.argument == null && normalizedArgs.isNotBlank()) {
            Log.i(RELOAD_TRACE_TAG, "ui.slash.rejected name=$name reason=arguments_not_allowed")
            updateState { it.composerFailure(it.selectedRuntimeId, L10n.tr("命令 /{0} 不接受参数", name)) }
            return null
        }
        if (command.argument?.required == true && normalizedArgs.isBlank()) {
            Log.i(RELOAD_TRACE_TAG, "ui.slash.rejected name=$name reason=argument_required")
            updateState { it.composerFailure(it.selectedRuntimeId, L10n.tr("命令 /{0} 需要参数", name)) }
            return null
        }
        // ADR-0049 §6.1：产生对话的 Slash（prompt / skill）在 idle 时按消息乐观显示；其他情况维持处理中（ADR-0055 §5）。
        val runtime = mutableState.value.runtimes[runtimeId]
        if (runtime != null && producesMessage(command, runtime)) return sendSlashMessage(runtime, name, normalizedArgs)
        if (OperationKinds.isConfigSetting(name) && normalizedArgs.isNotBlank()) {
            val label = command.argument?.options?.firstOrNull { it.value == normalizedArgs }?.label ?: normalizedArgs
            return submitConfig(runtimeId, name, normalizedArgs, label)
        }
        val commandId = relay.executeSlashCommand(runtimeId, name, normalizedArgs, optionCatalogId = command.argument?.optionCatalog?.id)
        Log.i(RELOAD_TRACE_TAG, "ui.slash.sent name=$name runtimeId=$runtimeId commandId=${commandId ?: "<not_sent>"}")
        trackCommand(commandId, runtimeId, L10n.tr("命令未发送：当前离线"))
        return commandId
    }

    /** 来源为 prompt / skill、会产生一条用户消息的命令，且当前可以执行（idle）。 */
    fun producesMessage(command: RuntimeSlashCommand, runtime: RuntimeSummary): Boolean = OperationKinds.slashProducesMessage(command, runtime)

    /** 立即显示本地用户气泡（正文为 `/name 参数`），`slash.execute` 携带 App id；后端声明 clientMessageId 后由权威行替换。 */
    private fun sendSlashMessage(runtime: RuntimeSummary, name: String, args: String): String? {
        val sessionId = runtime.sessionId ?: return null
        val messageId = UUID.randomUUID().toString()
        val commandId = relay.executeSlashCommand(runtime.runtimeId, name, args, messageId = messageId)
        trackCommand(commandId, runtime.runtimeId, L10n.tr("命令未发送：当前离线"))
        if (commandId == null) return null
        val text = if (args.isBlank()) "/$name" else "/$name $args"
        updateState { state ->
            val anchor = state.conversations[runtime.runtimeId]?.messages?.lastOrNull()?.messageId
            state.copy(pendingSends = state.pendingSends + (messageId to PendingSend(messageId, commandId, sessionId, text,
                emptyList(), null, System.currentTimeMillis(), anchor, slashName = name, slashArgs = args, runtimeId = runtime.runtimeId)))
        }
        return commandId
    }

    /** ADR-0049 §6.7 / S52：保存进度与本轮配置分开；连续选择只提交最新一次。 */
    private fun submitConfig(runtimeId: String, setting: String, value: String, label: String): String? {
        val target = OperationKinds.configTarget(runtimeId, setting)
        val state = mutableState.value
        if (state.ledger.active(target) != null) {
            updateState { it.copy(configSelections = it.configSelections + (target to (value to label))) }
            return target
        }
        // 已经是确认值：不需要切换。
        if (state.runtimes[runtimeId]?.let { OperationKinds.confirmedValue(it, setting) } == value) {
            updateState { it.copy(configFailures = it.configFailures - runtimeId) }
            return target
        }
        val commandId = UUID.randomUUID().toString()
        var created = false
        updateState { current ->
            val (next, creation) = current.createConfig(commandId, runtimeId, setting, value, label, System.currentTimeMillis())
            created = creation is LedgerCreation.Created
            if (created) next else current
        }
        if (!created) return null
        if (relay.executeSlashCommand(runtimeId, setting, value, commandId,
            optionCatalogId = state.capabilities[runtimeId]?.commands?.find { it.name == setting }?.argument?.optionCatalog?.id) == null) {
            updateState {
                val message = L10n.tr("命令未发送：当前离线")
                it.copy(ledger = it.ledger.remove(commandId),
                    configFailures = it.configFailures + (runtimeId to SessionConfigFailure(setting, value, message, it.runtimes[runtimeId]?.sessionId)))
            }
            return null
        }
        updateState { it.ledgerWritten(commandId, System.currentTimeMillis()) }
        return commandId
    }

    /** 前一次切换结束：最新一次选择与确认值不同就再提交。 */
    private fun resubmitConfigSelections() {
        val state = mutableState.value
        val due = state.configSelections.filterKeys { state.ledger.active(it) == null }
        if (due.isEmpty()) return
        updateState { it.copy(configSelections = it.configSelections - due.keys) }
        for ((target, selection) in due) {
            val (runtimeId, setting) = target.removePrefix("config:").let { it.substringBeforeLast(":") to it.substringAfterLast(":") }
            val runtime = mutableState.value.runtimes[runtimeId] ?: continue
            if (OperationKinds.confirmedValue(runtime, setting) != selection.first) submitConfig(runtimeId, setting, selection.first, selection.second)
        }
    }

    /** Home selections are routed explicitly, without opening a chat or changing its draft. */
    internal fun closeRuntimes(runtimeIds: Set<String>, plan: RuntimeClosePlan? = null, confirmed: Boolean = false,
                               fromChat: Boolean = false): Set<String> {
        val state = mutableState.value
        fun failure(id: String, message: String) = updateState { current ->
            if (fromChat && current.selectedRuntimeId == id) current.composerFailure(id, message) else current.closeTargetFailures(setOf(id), message)
        }
        if (!state.e2eReady) {
            val message = L10n.tr("关闭会话未发送：请先连接电脑。")
            runtimeIds.forEach { failure(it, message) }
            return emptySet()
        }
        return runtimeIds.filterTo(mutableSetOf()) { runtimeId ->
            val current = mutableState.value
            if (runtimeId !in current.runtimes || fromChat && current.selectedRuntimeId != runtimeId) return@filterTo false
            if (!current.canCloseRuntime(runtimeId)) {
                refreshAgentModel(runtimeId, force = true)
                failure(runtimeId, L10n.tr("部分会话暂不支持远程关闭，或可用命令尚未就绪，请稍后重试。"))
                return@filterTo false
            }
            val target = current.closeTarget(runtimeId) ?: return@filterTo false
            val entry = plan?.entries?.firstOrNull { it.target == target }
            if (!current.e2eReady || plan != null && (entry == null || !current.closeTargetIsCurrent(plan, target))) {
                failure(runtimeId, L10n.tr("会话已变化，请重新确认关闭。"))
                return@filterTo false
            }
            val consent = confirmed && entry?.impact?.needsConfirmation == true
            if (current.closeImpact(runtimeId)?.needsConfirmation == true && !consent) {
                failure(runtimeId, L10n.tr("会话活动已变化，请重新确认关闭。"))
                return@filterTo false
            }
            submitQuit(target, consent, current.runtimeCloseNegotiated)
        }
    }

    /** 账本的核对读取：本设备的私有回执（`DeviceView.operations`）。回复由 reducer 交回账本。 */
    private fun sendLedgerVerify(requestId: String) {
        val sent = relay.sendDeviceMessage(buildJsonObject {
            put("type", "agent.state.request")
            put("protocolVersion", PROTOCOL_VERSION)
            put("requestId", requestId)
            put("scope", "device")
            put("domains", buildJsonArray { add("operations") })
        })
        if (!sent) updateState { it.copy(ledgerReads = it.ledgerReads - requestId) }
    }

    /** ADR-0049 §7.5 `quit`：先记入账本、再写入通道，卡片随账本叠加立即隐藏；结算全部交给账本。 */
    private fun submitQuit(target: RuntimeCloseTarget, confirmed: Boolean, negotiated: Boolean): Boolean {
        val runtimeId = target.runtimeId
        val commandId = UUID.randomUUID().toString()
        var creation: LedgerCreation<LedgerPayload>? = null
        updateState { state ->
            val (next, created) = state.createQuit(commandId, runtimeId, System.currentTimeMillis())
            creation = created
            if (created is LedgerCreation.Created) next else state
        }
        when (creation) {
            is LedgerCreation.Created -> Unit
            is LedgerCreation.Conflict -> return true // 同一会话的关闭尚未结算，卡片已隐藏（L9）。
            else -> {
                updateState { it.sessionFailure(runtimeId, L10n.tr("关闭会话未发送：待确认的操作过多，请稍后重试。")) }
                return false
            }
        }
        val sent = if (negotiated) relay.closeSession(target, confirmed, commandId)
            else relay.executeSlashCommand(runtimeId, "quit", "", commandId)
        if (sent == null) {
            updateState { it.copy(ledger = it.ledger.remove(commandId)).sessionFailure(runtimeId, L10n.tr("关闭会话未发送，请连接电脑后重试")) }
            return false
        }
        updateState { it.ledgerWritten(commandId, System.currentTimeMillis()) }
        return true
    }

    fun updatePermissions(settingId: String, value: String, target: BotPermissionTarget? = null): String? {
        // Validate against the connection's live state, not a captured Compose
        // state, and route the command using that very same state read.
        val current = mutableState.value
        if (target != null && !current.canApplyBotPermissions(target)) return null
        val runtimeId = current.selectedRuntimeId ?: return null
        if (current.runtimes[runtimeId]?.domainAvailability?.get("permissions") != "ready") {
            refreshAgentModel(runtimeId, force = true)
            return null
        }
        val commandId = relay.updatePermissions(runtimeId, settingId, value)
        trackCommand(commandId, runtimeId, L10n.tr("权限设置未发送：当前离线"))
        return commandId
    }

    fun consumeCommandResult(commandId: String) {
        updateState { it.copy(commandResults = it.commandResults - commandId) }
    }

    fun stopRuntime(): String? {
        val runtimeId = mutableState.value.selectedRuntimeId ?: return null
        val commandId = relay.stop(runtimeId)
        trackCommand(commandId, runtimeId, L10n.tr("停止请求未发送：当前离线"))
        return commandId
    }

    /** Returns the command id while the withdrawal is pending, or null when it could not be sent. */
    /** ADR-0049 §6.3 `queueCancel`：队列项立即退场；回执、断线、期限与核对全部交给账本。 */
    fun cancelQueuedMessage(queueId: String): String? {
        val state = mutableState.value
        val runtimeId = state.selectedRuntimeId ?: return null
        if (isKimiCode(state.runtimes[runtimeId]?.agentKind, runtimeId) || state.conversations[runtimeId]?.queuedMessages?.get(queueId)?.state != "accepted") return null
        val commandId = UUID.randomUUID().toString()
        var created = false
        updateState { current ->
            val (next, creation) = current.createQueueCancel(commandId, runtimeId, queueId, System.currentTimeMillis())
            created = creation is LedgerCreation.Created
            if (created) next else current
        }
        if (!created) return null
        if (relay.cancelQueuedMessage(runtimeId, queueId, commandId) == null) {
            updateState { it.copy(ledger = it.ledger.remove(commandId)).conversationFailure(runtimeId, L10n.tr("撤回请求未发送，请连接电脑后重试")) }
            return null
        }
        updateState { it.ledgerWritten(commandId, System.currentTimeMillis()) }
        return commandId
    }

    /**
     * 下载一个 artifact。
     *
     * **下载总是向 Host 请求**（spec §9.4）：文件在电脑磁盘上，Host 常驻，读盘发分片不需要
     * 任何 Pi 进程参与——所以命令的 `runtimeId` 填 [RemoteState.hostId]，Relay 据此路由到
     * Host。`runtimeId` 参数只作来源标记（这条下载是哪个会话里的文件），用于列表分组与回溯。
     */
    /**
     * ADR-0038 §8：取回某条 Entry 的完整内容。
     *
     * 线路页码里这条是被截断的投影；完整内容只按需取一次，并留在 `fullEntries` 供查看/复制。
     * 已经取过就不重复请求。
     */
    fun requestFullEntry(runtimeId: String, entryId: String) {
        val state = mutableState.value
        if (entryId in state.fullEntries) return
        val sessionId = state.runtimes[runtimeId]?.sessionId ?: return
        scope.launch(Dispatchers.IO) {
            runCatching { relay.requestSessionEntry(runtimeId, sessionId, entryId) }
        }
    }


    fun requestChangeSummaries(runtimeId: String, entryIds: List<String>, turnIds: List<String>) {
        val state = mutableState.value
        val runtime = state.runtimes[runtimeId] ?: return
        val session = runtime.sessionId ?: return
        if (state.connection != RelayConnection.ONLINE || state.selectedRuntimeId != runtimeId) return
        changeWindow.value = ChangeWindow(runtimeId, session, state.agentModelEpoch, generation, entryIds, turnIds)
    }

    fun readChangeManifest(runtimeId: String, summary: TurnChangeSummary) {
        updateState { state ->
            if (!matchesChangeScope(state, runtimeId, summary)) return@updateState state
            val changes = state.turnChanges[runtimeId] ?: return@updateState state
            val manifest = changes.manifests[summary.versionKey] ?: ChangeManifest(summary)
            state.copy(turnChanges = state.turnChanges + (runtimeId to changes.copy(manifests = changes.manifests +
                (summary.versionKey to manifest.request()))))
        }
        flushChangeRequests()
    }

    fun openChangeViewer(runtimeId: String, summary: TurnChangeSummary, file: FileChangeMetadata) {
        closeChangeViewer()
        val current = mutableState.value
        if (!matchesChangeScope(current, runtimeId, summary)) return
        val manifest = current.turnChanges[runtimeId]?.manifests?.get(summary.versionKey) ?: return
        if (file !in manifest.files) return
        updateState { it.copy(changeViewer = FileChangeViewer(runtimeId, summary, file.fileId).select(file)) }
        readChangeManifest(runtimeId, summary)
        flushChangeRequests()
    }

    fun selectChangeFile(fileId: String) {
        val state = mutableState.value
        val viewer = state.changeViewer ?: return
        if (viewer.selectedFileId == fileId) return
        val file = state.turnChanges[viewer.runtimeId]?.manifests?.get(viewer.summary.versionKey)?.files?.firstOrNull { it.fileId == fileId } ?: return
        relay.sendToolCommand(viewer.runtimeId, viewer.cancelCommand())
        updateState { current -> if (current.changeViewer != viewer) current else current.copy(changeViewer = viewer.select(file)) }
        flushChangeRequests()
    }

    fun closeChangeViewer() {
        val viewer = mutableState.value.changeViewer ?: return
        updateState { it.copy(changeViewer = null) }
    }

    fun readChangeDetail() {
        updateState { it.copy(changeViewer = it.changeViewer?.request()) }
        flushChangeRequests()
    }

    fun rememberChangePosition(fileId: String, index: Int, offset: Int) {
        updateState { state ->
            val viewer = state.changeViewer ?: return@updateState state
            val cache = viewer.cache[fileId] ?: return@updateState state
            if (cache.scrollIndex == index && cache.scrollOffset == offset) return@updateState state
            state.copy(changeViewer = viewer.copy(cache = viewer.cache + (fileId to cache.copy(scrollIndex = index.coerceAtLeast(0), scrollOffset = offset.coerceAtLeast(0)))))
        }
    }

    private fun matchesChangeScope(state: RemoteState, runtimeId: String, summary: TurnChangeSummary): Boolean {
        val runtime = state.runtimes[runtimeId] ?: return false
        return summary.agent.hostId == state.hostId && summary.agent.sessionId == runtime.sessionId && summary.agent.agentKind == runtime.agentKind
    }

    private fun flushChangeRequests() {
        scope.launch(Dispatchers.Default) { changeRequestLock.withLock { sendChangeRequests() } }
    }

    private fun sendChangeRequests() {
        val state = mutableState.value
        if (state.connection != RelayConnection.ONLINE) return
        val commands = state.turnChanges.flatMap { (runtime, changes) ->
            listOfNotNull(changes.request?.command(runtime)?.let { runtime to it }) +
                changes.manifests.values.mapNotNull { manifest -> manifest.command(runtime)?.let { runtime to it } }
        } + listOfNotNull(state.changeViewer?.let { viewer -> viewer.command()?.let { viewer.runtimeId to it } })
        val active = commands.mapNotNull { it.second["requestId"]?.jsonPrimitive?.contentOrNull }.toSet()
        synchronized(sentChangeRequests) { sentChangeRequests.retainAll(active) }
        commands.forEach { (runtime, command) ->
            val id = command["requestId"]?.jsonPrimitive?.contentOrNull ?: return@forEach
            if (!synchronized(sentChangeRequests) { sentChangeRequests.add(id) }) return@forEach
            val sent = relay.sendToolCommand(runtime, command) != null
            scope.launch {
                delay(if (sent) 30_000 else 500)
                if (!synchronized(sentChangeRequests) { sentChangeRequests.remove(id) }) return@launch
                updateState { current ->
                    val changes = current.turnChanges[runtime]
                    current.copy(changeViewer = current.changeViewer?.failed(id, L10n.tr("差异读取超时，可重试")),
                        turnChanges = if (changes == null) current.turnChanges else current.turnChanges + (runtime to changes.copy(
                            request = changes.request?.takeUnless { it.requestId == id },
                            error = if (changes.request?.requestId == id) L10n.tr("文件概况读取超时") else changes.error,
                            manifests = changes.manifests.mapValues { (_, manifest) -> if (manifest.requestId == id)
                                manifest.copy(requestId = null, error = L10n.tr("文件清单读取超时，可重试")) else manifest })))
                }
            }
        }
    }

    private val sentToolRequests = mutableMapOf<String, Long>()
    private var toolExportJob: Job? = null

    fun expandFoldedProcessSpan(runtimeId: String, span: SessionFoldedProcessSpan) {
        val pairedDevice = device ?: return
        val connectionGeneration = generation
        val initial = mutableState.value
        val conversation = initial.conversations[runtimeId] ?: return
        if (span.anchorEntryId in conversation.expandingProcessAnchors) return
        val isOffline = runtimeId.startsWith("offline:")
        val runtime = if (isOffline) null else initial.runtimes[runtimeId]
        val sessionId = if (isOffline) runtimeId.removePrefix("offline:") else runtime?.sessionId ?: return
        val storageId = if (isOffline) sessionId else (runtime?.codexCatalogId ?: sessionId)

        updateState { state ->
            val currentConv = state.conversations[runtimeId] ?: return@updateState state
            state.copy(
                conversations = state.conversations + (runtimeId to currentConv.copy(
                    expandingProcessAnchors = currentConv.expandingProcessAnchors + span.anchorEntryId,
                    processExpandErrors = currentConv.processExpandErrors - span.anchorEntryId,
                    revision = currentConv.revision + 1,
                )),
            )
        }

        scope.launch(Dispatchers.IO) {
            val cached = runCatching {
                synchronized(sessionGraphStore) {
                    sessionGraphStore.readCachedFoldedRange(
                        pairedDevice,
                        storageId,
                        span.anchorEntryId,
                        span.firstEntryId,
                    )?.also {
                        sessionGraphStore.upsert(
                            pairedDevice,
                            storageId,
                            emptyList(),
                            clearedFoldedAnchors = listOf(span.anchorEntryId),
                        )
                    }
                }
            }.getOrNull()

            if (cached != null) {
                val (entries, displayCache) = cached
                val batch = displayCache.version?.let { ver ->
                    DisplayBatch(
                        projectionVersion = ver,
                        entries = entries.mapNotNull { displayCache.entries[it.entryId] },
                        windowStart = displayCache.windowStart,
                    )
                }
                updateState { state ->
                    if (device != pairedDevice) state
                    else state.applyExpandedProcessPage(
                        runtimeId = runtimeId,
                        sessionId = sessionId,
                        anchorEntryId = span.anchorEntryId,
                        committedEntries = entries,
                        committedDisplay = batch,
                        turnTimings = emptyList(),
                        remainingSpan = null,
                    )
                }
                return@launch
            }

            if (isOffline || !shouldConnect || connectionGeneration != generation ||
                mutableState.value.connection != RelayConnection.ONLINE || !mutableState.value.e2eReady) {
                updateState { state ->
                    val currentConv = state.conversations[runtimeId] ?: return@updateState state
                    state.copy(
                        conversations = state.conversations + (runtimeId to currentConv.copy(
                            expandingProcessAnchors = currentConv.expandingProcessAnchors - span.anchorEntryId,
                            processExpandErrors = currentConv.processExpandErrors + (
                                span.anchorEntryId to L10n.tr("当前未连接电脑，无法加载未缓存步骤")
                            ),
                            revision = currentConv.revision + 1,
                        )),
                    )
                }
                return@launch
            }

            val requestId = UUID.randomUUID().toString()
            val targetLeaf = mutableState.value.runtimeSessionViews[runtimeId]?.leafId
                ?: mutableState.value.runtimes[runtimeId]?.sessionLeafId
            pendingProcessExpands[requestId] = PendingProcessExpand(
                runtimeId = runtimeId,
                sessionId = sessionId,
                anchorEntryId = span.anchorEntryId,
                firstEntryId = span.firstEntryId,
                connectionGeneration = connectionGeneration,
            )
            val sent = runCatching {
                relay.readSessionProcess(
                    runtimeId = runtimeId,
                    sessionId = sessionId,
                    requestId = requestId,
                    anchorEntryId = span.anchorEntryId,
                    firstEntryId = span.firstEntryId,
                    targetLeafId = targetLeaf,
                    maxEntries = 120,
                )
            }.getOrNull()
            if (sent == null) {
                pendingProcessExpands.remove(requestId)
                updateState { state ->
                    val currentConv = state.conversations[runtimeId] ?: return@updateState state
                    state.copy(
                        conversations = state.conversations + (runtimeId to currentConv.copy(
                            expandingProcessAnchors = currentConv.expandingProcessAnchors - span.anchorEntryId,
                            processExpandErrors = currentConv.processExpandErrors + (
                                span.anchorEntryId to L10n.tr("步骤读取请求发送失败，请重试")
                            ),
                            revision = currentConv.revision + 1,
                        )),
                    )
                }
                return@launch
            }
            delay(20_000)
            val expired = pendingProcessExpands.remove(requestId) ?: return@launch
            updateState { state ->
                val currentConv = state.conversations[expired.runtimeId] ?: return@updateState state
                if (expired.anchorEntryId !in currentConv.expandingProcessAnchors) return@updateState state
                state.copy(
                    conversations = state.conversations + (expired.runtimeId to currentConv.copy(
                        expandingProcessAnchors = currentConv.expandingProcessAnchors - expired.anchorEntryId,
                        processExpandErrors = currentConv.processExpandErrors + (
                            expired.anchorEntryId to L10n.tr("加载步骤超时，请重试")
                        ),
                        revision = currentConv.revision + 1,
                    )),
                )
            }
        }
    }

    fun openToolDetail(runtimeId: String, summary: ToolSummary, part: String = summary.contents.firstOrNull { it.availability != "absent" }?.part ?: "arguments") {
        closeToolDetail()
        closeChangeViewer()
        val current = mutableState.value
        val runtime = current.runtimes[runtimeId]
        if (current.hostId != summary.tool.agent.hostId || runtime?.sessionId != summary.tool.agent.sessionId || runtime?.agentKind != summary.tool.agent.agentKind) {
            updateState { it.copy(toolDetail = ToolDetailView(runtimeId, summary, part).copy(error = L10n.tr("该工具所属会话当前未连接，无法读取未缓存的详情"))) }
            return
        }
        updateState { it.copy(toolDetail = ToolDetailView(runtimeId, summary, part).request()) }
        flushToolRequests()
    }
    fun closeToolDetail() {
        toolExportJob?.cancel(); toolExportJob = null
        val detail = mutableState.value.toolDetail ?: return
        relay.sendToolCommand(detail.runtimeId, buildJsonObject {
            put("type", "session.tool.content.cancel"); put("requestId", UUID.randomUUID().toString()); put("runtimeId", detail.runtimeId)
            put("viewerId", detail.viewerId); put("readId", detail.read?.readId ?: "cancel-pending")
        })
        updateState { it.copy(toolDetail = null) }
    }
    fun readToolDetail(follow: Boolean? = null, clear: Boolean = false) {
        updateState { state ->
            val detail = state.toolDetail ?: return@updateState state
            if (detail.exporting) return@updateState state
            val next = detail.copy(follow = follow ?: detail.follow)
            if (next.requestId != null) state.copy(toolDetail = next)
            else state.copy(toolDetail = (if (clear) next.copy(text = "") else next).request(fresh = next.nextCursor == null))
        }
        flushToolRequests()
    }
    fun stopToolFollow() { updateState { it.copy(toolDetail = it.toolDetail?.copy(follow = false)) } }

    /** Export a fixed range page by page; raw text never accumulates in the chat cache. */
    fun exportToolDetail(uri: Uri, runtimeId: String, summary: ToolSummary, part: String) {
        openToolDetail(runtimeId, summary, part)
        val viewer = mutableState.value.toolDetail?.viewerId ?: return
        updateState { it.copy(toolDetail = it.toolDetail?.copy(exporting = true, follow = false)) }
        toolExportJob = scope.launch(Dispatchers.IO) {
            var complete = false
            try {
                application.contentResolver.openOutputStream(uri, "w")?.use { output ->
                    var written = 0L
                    while (true) {
                        val state = withTimeout(35_000) { mutableState.first {
                            it.toolDetail?.viewerId != viewer || it.toolDetail.requestId == null
                        } }
                        val detail = state.toolDetail?.takeIf { it.viewerId == viewer } ?: throw CancellationException()
                        detail.error?.let { throw IllegalStateException(it) }
                        check(detail.gaps.isEmpty()) { L10n.tr("内容存在缺失范围，未导出不完整文件") }
                        val bytes = detail.text.toByteArray(Charsets.UTF_8)
                        check(written + bytes.size <= 64 * 1024 * 1024) { L10n.tr("导出达到 64 MiB 上限") }
                        output.write(bytes); written += bytes.size
                        val hasNext = detail.nextCursor != null
                        updateState { current -> if (current.toolDetail?.viewerId != viewer) current else current.copy(
                            toolDetail = current.toolDetail.copy(text = "", exportedBytes = written,
                                exporting = hasNext, exportComplete = !hasNext).let { if (hasNext) it.request() else it }) }
                        if (!hasNext) { output.flush(); complete = true; break }
                        flushToolRequests()
                    }
                } ?: error(L10n.tr("无法创建导出文件"))
            } catch (error: Exception) {
                updateState { current -> if (current.toolDetail?.viewerId != viewer) current else current.copy(
                    toolDetail = current.toolDetail.copy(exporting = false, exportComplete = false, requestId = null, follow = false,
                        error = if (error is CancellationException) L10n.tr("导出已取消") else error.message ?: L10n.tr("导出失败"))) }
            } finally {
                if (!complete) withContext(NonCancellable + Dispatchers.IO) {
                    val removed = if (uri.scheme == "file") runCatching {
                        uri.path?.let { path -> java.io.File(path).let { !it.exists() || it.delete() } } == true
                    }.getOrDefault(false) else {
                        runCatching { DocumentsContract.deleteDocument(application.contentResolver, uri) }.getOrDefault(false) ||
                            runCatching { application.contentResolver.delete(uri, null, null) > 0 }.getOrDefault(false)
                    }
                    if (!removed) updateState { it.conversationFailure(it.selectedRuntimeId, L10n.tr("未完成的工具导出文件无法删除，请在文件管理器中删除")) }
                }
            }
        }
    }

    private fun flushToolRequests() {
        flushChangeRequests()
        val state = mutableState.value
        if (state.connection != RelayConnection.ONLINE) return
        val commands = state.toolInventories.mapNotNull { (runtime, replica) -> replica.command(runtime)?.let { runtime to it } } +
            listOfNotNull(state.toolDetail?.let { detail -> detail.command()?.let { detail.runtimeId to it } })
        val active = commands.mapNotNull { it.second["requestId"]?.jsonPrimitive?.contentOrNull }.toSet()
        synchronized(sentToolRequests) { sentToolRequests.keys.retainAll(active) }
        commands.forEach { (runtime, command) ->
            val id = command["requestId"]?.jsonPrimitive?.contentOrNull ?: return@forEach
            val first = synchronized(sentToolRequests) {
                if (id in sentToolRequests) false else { sentToolRequests[id] = System.currentTimeMillis(); true }
            }
            if (!first) return@forEach
            val sent = relay.sendToolCommand(runtime, command) != null
            scope.launch {
                delay(if (sent) 30_000 else 500)
                val pending = synchronized(sentToolRequests) { sentToolRequests.remove(id) != null }
                if (pending) updateState { current ->
                    if (current.toolDetail?.requestId == id) current.copy(toolDetail = current.toolDetail.copy(requestId = null, follow = false, error = L10n.tr("详情读取超时，可重试")))
                    else if (current.toolInventories[runtime]?.requestId == id) current.copy(
                        toolInventories = current.toolInventories + (runtime to current.toolInventories.getValue(runtime).failed(L10n.tr("工具清单读取超时"))),
                        pendingToolConversations = current.pendingToolConversations - runtime,
                        sessionSyncRequests = current.sessionSyncRequests + runtime)
                    else current
                }
            }
        }
    }

    /** Returns whether a download was queued (the caller's download feedback depends on it). */
    fun downloadArtifact(artifact: RemoteArtifact): Boolean {
        if (isKimiCode(null, mutableState.value.selectedRuntimeId)) return false;
        val hostId = mutableState.value.hostId ?: run {
            updateState { it.connectionFailure(FeedbackLevel.F4, L10n.tr("请先配对电脑"), FeedbackCondition.PAIRING) }
            return false
        }
        artifact.path?.let { path ->
            return startFileDownload(hostId, path, artifact.fileName)
        }
        val taskId = artifactDownloadTaskId(hostId, artifact.artifactId)
        val task = mutableState.value.downloads[taskId] ?: ArtifactDownload(
            taskId = taskId,
            runtimeId = hostId,
            displayName = artifact.fileName,
            sourceArtifactId = artifact.artifactId,
            artifact = artifact,
        )
        return startDownload(task, hostId) { offset -> relay.downloadArtifact(hostId, artifact.artifactId, offset) }
    }

    /**
     * 按路径下载一个文件。
     *
     * 命令一律发给 Host——能读这个文件的就是它；任务不记录是从哪个会话点开的。
     * 未配对 Host 时直接报错，而不是把请求丢给某个 runtime。
     */
    fun downloadFile(path: String, fromSharedWorkspace: Boolean = false): Boolean {
        if (path.isBlank() || (!fromSharedWorkspace && isKimiCode(null, mutableState.value.selectedRuntimeId))) return false
        val hostId = mutableState.value.hostId
        if (hostId == null) {
            updateState { it.connectionFailure(FeedbackLevel.F4, L10n.tr("请先配对电脑"), FeedbackCondition.PAIRING) }
            return false
        }
        return startFileDownload(hostId, path.trim())
    }

    /** Local downloads and original resource bytes can be shared without an active connection. */
    internal suspend fun prepareWorkspaceShare(entry: SharedWorkspaceEntryUi): ShareFile {
        if (!entry.canShareOriginal()) throw FileShareFailure(L10n.tr("无法分享此文件"))
        val path = entry.path.trim()
        var ownedDirectory: java.io.File? = null
        return try {
            withContext(Dispatchers.IO) {
                pruneShareFiles(application)
                val local = mutableState.value.downloads.values.firstNotNullOfOrNull { task ->
                    if (task.sourcePath == path && task.artifact?.size == entry.sizeBytes) prepareDownloadedShare(application, task) else null
                }
                if (local != null) return@withContext local

                val id = WORKSPACE_SHARE_COMMAND_PREFIX + UUID.randomUUID()
                val directory = shareFileDirectory(application, id)
                ownedDirectory = directory
                val resource = synchronized(sharedWorkspaceResourceCacheLock) { sharedWorkspaceResourceCache[path] }
                if (resource != null && resource.bytes.size.toLong() == entry.sizeBytes) {
                    val file = java.io.File(java.io.File(directory, "payload"), safeShareFilename(entry.name))
                    check(file.parentFile?.mkdirs() == true)
                    file.writeBytes(resource.bytes)
                    stagedShareFile(application, file, directory, resource.mimeType ?: entry.mimeType)
                } else {
                    if (entry.sizeBytes > WORKSPACE_SHARE_MAX_BYTES) {
                        throw FileShareFailure(L10n.tr("文件过大，请先下载到手机再分享"))
                    }
                    val done = downloadForSharing(id, path, entry.name)
                    val file = java.io.File(checkNotNull(done.savedLocation))
                    stagedShareFile(application, file, directory, done.artifact?.mimeType ?: entry.mimeType)
                }
            }
        } catch (failure: Throwable) {
            // Also covers cancellation while withContext is dispatching the prepared result back.
            withContext(NonCancellable + Dispatchers.IO) { ownedDirectory?.deleteRecursively() }
            throw failure
        }
    }

    private suspend fun downloadForSharing(id: String, path: String, filename: String): ArtifactDownload {
        try {
            // Use the same ordering lock as artifact.started. Register the exact command before
            // sending it, so even a fast LAN reply cannot become a normal download.
            relayStateLock.withLock {
                val state = mutableState.value
                if (!state.e2eReady || state.connection != RelayConnection.ONLINE) {
                    throw FileShareFailure(L10n.tr("连接电脑后可下载文件。"))
                }
                val task = ArtifactDownload(id, hostId, hostId, filename, commandId = id, sourcePath = path)
                artifactDownloadStore.register(task)
                artifactDownloadStore.bindCommand(id, id)
                updateState { it.copy(
                    downloads = it.downloads + (id to task),
                    pendingCommands = it.pendingCommands + (id to hostId),
                    pendingDownloads = it.pendingDownloads + (id to PendingDownload(id, hostId, 0)),
                ) }
                if (relay.downloadFile(hostId, path, commandId = id) == null) {
                    throw FileShareFailure(L10n.tr("连接电脑后可下载文件。"))
                }
            }
            val settled = withTimeoutOrNull(180_000) {
                mutableState.first { state ->
                    !state.e2eReady || state.connection != RelayConnection.ONLINE ||
                        state.downloads[id]?.status !in setOf("queued", "downloading")
                }
            } ?: throw FileShareFailure(L10n.tr("无法分享此文件"))
            val task = settled.downloads[id]
            if (task?.status == "completed") return task
            if (!settled.e2eReady) throw FileShareFailure(L10n.tr("连接电脑后可下载文件。"))
            val tooLarge = L10n.tr("文件过大，请先下载到手机再分享")
            throw FileShareFailure(if (task?.error == tooLarge) tooLarge else L10n.tr("无法分享此文件"))
        } finally {
            // Cancellation never stops a regular download of the same path. Keep a verified
            // result only long enough for the OS to consume its URI.
            withContext(NonCancellable) { relayStateLock.withLock {
                deleteDownloads(setOf(id))
                updateState { it.copy(pendingDownloads = it.pendingDownloads - id, pendingCommands = it.pendingCommands - id) }
            } }
        }
    }

    fun cancelDownload(taskId: String) {
        val task = mutableState.value.downloads[taskId] ?: return
        if (task.status !in setOf("queued", "downloading", "paused")) return
        val cancelled = artifactDownloadStore.cancel(taskId) ?: return
        val nextTask = artifactDownloadStore.load().firstOrNull { it.taskId == taskId } ?: return
        updateState { it.copy(
            downloads = it.downloads + (taskId to nextTask),
            pendingCommands = task.commandId?.let { id -> it.pendingCommands - id } ?: it.pendingCommands,
            pendingDownloads = task.commandId?.let { id -> it.pendingDownloads - id } ?: it.pendingDownloads,
        ) }
        if (cancelled.transferId != null) {
            // 范围下载由 Host 服务：取消走 E2E 给它。
            val hostId = mutableState.value.hostId ?: cancelled.runtimeId
            relay.cancelArtifact(hostId, cancelled.transferId)
        }
    }

    /**
     * 用户删除下载记录。
     *
     * 回执只包含**被停掉的在途下载**（已下完的任务没有传输要取消、也没有分片要删），所以列表按
     * 请求的 id 撤行，而不是按回执——只看回执会让已完成的记录留在列表里。与 `removeUploads` 同构。
     */
    fun deleteDownloads(taskIds: Set<String>) {
        if (taskIds.isEmpty()) return
        val tasks = mutableState.value.downloads
        val stopped = artifactDownloadStore.delete(taskIds)
        val deletedIds = taskIds.filterTo(mutableSetOf()) { it in tasks }
        if (deletedIds.isEmpty()) return
        val pendingCommandIds = deletedIds.mapNotNull { tasks[it]?.commandId }.toSet()
        updateState { it.copy(
            downloads = it.downloads - deletedIds,
            pendingCommands = it.pendingCommands - pendingCommandIds,
            pendingDownloads = it.pendingDownloads - pendingCommandIds,
        ) }
        val hostId = mutableState.value.hostId
        stopped.forEach { result ->
            val transferId = result.transferId ?: return@forEach
            if (hostId != null) relay.cancelArtifact(hostId, transferId)
        }
    }

    fun retryDownload(taskId: String) {
        val task = mutableState.value.downloads[taskId] ?: return
        // 下载永远问 Host（§9.4）：文件在磁盘上，Host 常驻，与「产生它的那个进程还在不在」无关。
        val hostId = mutableState.value.hostId ?: run {
            updateState { it.connectionFailure(FeedbackLevel.F4, L10n.tr("请先配对电脑"), FeedbackCondition.PAIRING) }
            return
        }
        when {
            task.sourcePath != null -> startDownload(task, hostId) { offset ->
                relay.downloadFile(hostId, task.sourcePath, offset)
            }
            task.sourceArtifactId != null -> startDownload(task, hostId) { offset ->
                relay.downloadArtifact(hostId, task.sourceArtifactId, offset)
            }
        }
    }

    private fun startFileDownload(
        hostId: String,
        path: String,
        displayName: String = downloadDisplayName(path),
    ): Boolean {
        val taskId = fileDownloadTaskId(hostId, path)
        val task = mutableState.value.downloads[taskId] ?: ArtifactDownload(
            taskId = taskId,
            runtimeId = hostId,
            hostId = hostId,
            displayName = displayName,
            sourcePath = path,
        )
        return startDownload(task, hostId) { offset -> relay.downloadFile(hostId, path, offset) }
    }

    /** True once the request is on its way; false when it is already running or could not be sent. */
    private fun startDownload(task: ArtifactDownload, hostId: String, send: (Long) -> String?): Boolean {
        if (task.commandId != null && task.status in setOf("queued", "downloading")) return false
        val offset = artifactDownloadStore.resumeOffset(task)
        val queued = task.copy(
            hostId = hostId,
            commandId = null,
            transferId = null,
            status = "queued",
            receivedBytes = offset,
            savedLocation = if (offset == 0L) null else task.savedLocation,
            error = null,
        )
        artifactDownloadStore.register(queued)
        updateState { it.copy(downloads = it.downloads + (task.taskId to queued)) }
        val commandId = send(offset)
        if (commandId == null) {
            val failed = queued.copy(status = "failed", error = L10n.tr("文件下载请求未发送：当前离线"))
            artifactDownloadStore.register(failed)
            updateState { it.copy(downloads = it.downloads + (task.taskId to failed)) }
            return false
        }
        val requested = queued.copy(commandId = commandId)
        artifactDownloadStore.register(requested)
        artifactDownloadStore.bindCommand(commandId, task.taskId)
        updateState { it.copy(
            downloads = it.downloads + (task.taskId to requested),
            pendingCommands = it.pendingCommands + (commandId to hostId),
            pendingDownloads = it.pendingDownloads + (commandId to PendingDownload(task.taskId, hostId, offset)),
        ) }
        return true
    }

    fun respondConfirm(request: PendingInteraction, approved: Boolean): Boolean {
        return respond(request, OperationKinds.confirmSummary(request, approved)) { runtimeId, commandId ->
            relay.respond(runtimeId, request, "confirm", booleanValue = approved, commandId = commandId)
        }
    }

    fun respondValue(request: PendingInteraction, value: String): Boolean {
        return respond(request, OperationKinds.valueSummary(request, value)) { runtimeId, commandId ->
            relay.respond(runtimeId, request, request.kind, stringValue = value, commandId = commandId)
        }
    }

    fun respondValues(request: PendingInteraction, values: List<String>): Boolean {
        return respond(request, OperationKinds.valuesSummary(request, values)) { runtimeId, commandId ->
            relay.respond(runtimeId, request, "multi-select", stringValues = values, commandId = commandId)
        }
    }

    fun respondQuestionnaire(request: PendingInteraction, answers: List<QuestionnaireAnswer>?): Boolean {
        return respond(request, if (answers == null) L10n.tr("已取消") else L10n.tr("已提交")) { runtimeId, commandId ->
            relay.respondQuestionnaire(runtimeId, request, answers, commandId)
        }
    }

    fun cancelInteraction(request: PendingInteraction) {
        respond(request, L10n.tr("已取消")) { runtimeId, commandId -> relay.respond(runtimeId, request, "cancel", commandId = commandId) }
    }

    internal fun setTransferFeedbackScope(downloads: Boolean, uploadIds: Set<String>) { transferFeedbackScope = TransferFeedbackScope(downloads, uploadIds) }
    fun setAppForeground(foreground: Boolean, backgroundGraceMs: Long = 0L) {
        if (foreground) {
            val (returningFromBackground, graceExpired) = synchronized(appForegroundLock) {
                backgroundGraceGeneration += 1L
                backgroundGraceJob?.cancel()
                backgroundGraceJob = null
                val wasBg = wasAppBackgrounded
                val elapsedBgMs = if (wasBg && backgroundedAtMs > 0L) {
                    (monotonicClockMs() - backgroundedAtMs).coerceAtLeast(0L)
                } else {
                    0L
                }
                val expired = wasBg && (
                    backgroundGraceExpired ||
                        (backgroundGraceLimitMs > 0L && elapsedBgMs >= backgroundGraceLimitMs)
                    )
                wasAppBackgrounded = false
                backgroundedAtMs = 0L
                backgroundGraceLimitMs = 0L
                backgroundGraceExpired = false
                wasBg to expired
            }
            relay.setForegroundActive(true)
            wakeConnectionOnForeground(
                probeExistingSocket = returningFromBackground,
                forceReconnect = graceExpired,
            )
            if (graceExpired && remoteDesktop.isBackgroundSuspended()) {
                remoteDesktop.expireBackgroundSuspensionLocally()
            }
        } else {
            val nowMs = monotonicClockMs()
            if (backgroundGraceMs > 0L) {
                synchronized(appForegroundLock) {
                    val gen = ++backgroundGraceGeneration
                    wasAppBackgrounded = true
                    backgroundedAtMs = nowMs
                    backgroundGraceLimitMs = backgroundGraceMs
                    backgroundGraceExpired = false
                    backgroundGraceJob?.cancel()
                    backgroundGraceJob = scope.launch {
                        delay(backgroundGraceMs)
                        val shouldDeactivate = synchronized(appForegroundLock) {
                            if (backgroundGraceGeneration == gen && wasAppBackgrounded) {
                                backgroundGraceJob = null
                                backgroundGraceExpired = true
                                true
                            } else {
                                false
                            }
                        }
                        if (shouldDeactivate) {
                            relay.setForegroundActive(false)
                        }
                    }
                }
            } else {
                synchronized(appForegroundLock) {
                    backgroundGraceGeneration += 1L
                    wasAppBackgrounded = true
                    backgroundedAtMs = nowMs
                    backgroundGraceLimitMs = 0L
                    backgroundGraceExpired = true
                    backgroundGraceJob?.cancel()
                    backgroundGraceJob = null
                }
                relay.setForegroundActive(false)
            }
        }
    }
    fun setFeedbackVisible(visible: Boolean, appForeground: Boolean = visible, backgroundGraceMs: Long = 0L) {
        setAppForeground(appForeground, backgroundGraceMs = if (!appForeground) backgroundGraceMs else 0L)
        if (!visible) {
            browserPreview.close()
            if (remoteDesktop.hasActiveOrPendingSession()) {
                if (!appForeground && backgroundGraceMs > 0L) {
                    remoteDesktop.onScreenBackgrounded(backgroundGraceMs)
                } else {
                    remoteDesktop.stopSession(sendStop = true, preservePreferences = true)
                }
            }
        } else if (remoteDesktop.isBackgroundSuspended()) {
            remoteDesktop.onScreenStarted(allowAutoStart = false)
        }
        if (mutableState.value.feedback.foreground != visible) {
            updateState { it.copy(feedback = it.feedback.visible(visible)) }
        }
    }
    private fun wakeConnectionOnForeground(probeExistingSocket: Boolean, forceReconnect: Boolean = false) {
        reconnectDelayMs = 500L
        if (!shouldConnect || pairingAwaitingAccept) return
        val credential = device
        if (reconnectJob?.isActive == true || (mutableState.value.connection != RelayConnection.ONLINE && !relay.hasActiveAttempt())) {
            reconnectJob?.cancel()
            reconnectJob = null
            connect(credential)
        } else {
            relay.wakeOnForeground(
                probeExistingSocket = probeExistingSocket,
                forceReconnect = forceReconnect,
            )
        }
    }
    fun clearFeedbackScope() {
        updateState { it.copy(feedback = it.feedback.clearScope(preservingConnectionConditions = true), menuOptionErrors = emptyMap(), sessionListError = null, sessionOperationErrors = emptyMap(),
            conversations = it.conversations.mapValues { (_, value) -> value.copy(operationError = null) }) }
    }
    fun dismissToast(key: String) { updateState { it.copy(feedback = it.feedback.dismissToast(key)) } }
    fun showShortFeedback(message: String, key: String, action: FeedbackAction? = null) { updateState { it.presentFeedback(FeedbackLevel.F3, message, key, action = action) } }
    fun retryFeedbackConnection() { device?.let { connect(it) } }
    fun clearError() {
        updateState { it.copy(feedback = it.feedback.dismissBanner(it.feedback.banner?.key ?: "")) }
    }

    /**
     * 诊断现场。
     *
     * 手机出问题时，logcat 抓不到（没插 USB / 没开开发者），界面上又只有一个笼统的报错，
     * 排障就只能靠猜——这台手机到底配到了谁、加密通道有没有建立、最近发生了什么，
     * 一次摊开，一张截图就能定位。
     */
    fun diagnosticReport(): String {
        val credential = device
        val current = mutableState.value
        val version = runCatching {
            application.packageManager.getPackageInfo(application.packageName, 0).versionName
        }.getOrNull() ?: L10n.tr("<未知>")
        return buildString {
            appendLine(L10n.tr("版本 {0}", version))
            appendLine(L10n.tr("连接状态 {0}    加密通道 {1}", current.connection, if (current.e2eReady) L10n.tr("已建立") else L10n.tr("未建立")))
            appendLine(L10n.tr("中继地址 {0}", credential.relayUrl))
            appendLine(L10n.tr("本机 deviceId {0}", credential.deviceId))
            appendLine(L10n.tr("配对电脑 hostId {0}    名称 {1}", pairing.hostId, pairing.hostName ?: "-"))
            appendLine(L10n.tr("配对电脑 hostPub {0}", pairing.hostPub.take(12)))
            appendLine(
                "pskRoot " + pairing.pskRoot.takeIf { it.isNotBlank() }?.let { L10n.tr("有（{0}…）", it.take(8)) }.orEmpty().ifEmpty { L10n.tr("<缺失>") },
            )
            appendLine(L10n.tr("选中 runtime {0}    传输路径 {1}", current.selectedRuntimeId ?: "-", current.path ?: "-"))
            current.error?.let { appendLine(L10n.tr("当前报错 {0}", it)) }
            appendLine(L10n.tr("──── 最近事件（新 → 旧）────"))
            append(relay.recentTraces().asReversed().joinToString("\n"))
        }
    }

    /** ADR-0049 §6.5 `respond`：面板立即收起，原位显示回答摘要；回执、断线、期限与核对全部交给账本。 */
    private fun respond(request: PendingInteraction, summary: String, send: (String, String) -> String?): Boolean {
        val current = mutableState.value
        val runtimeId = current.selectedRuntimeId ?: return false
        val conversation = current.conversations[runtimeId] ?: return false
        val pending = conversation.interactions[request.requestId] ?: return false
        if (!isMobileSupportedInteractionKind(pending.kind) || pending.kind != request.kind || pending.extensionId != request.extensionId) return false
        if (current.runtimes[runtimeId]?.domainAvailability?.get("interactions") != "ready") {
            refreshAgentModel(runtimeId, force = true)
            return false
        }
        if (!current.e2eReady || pending.submitted || isInteractionExpired(pending, System.currentTimeMillis())) return false
        val commandId = UUID.randomUUID().toString()
        var created = false
        updateState { latest ->
            val (next, creation) = latest.createRespond(commandId, runtimeId, request.requestId, summary, System.currentTimeMillis())
            created = creation is LedgerCreation.Created
            if (created) next else latest
        }
        if (!created) return false
        if (send(runtimeId, commandId) == null) {
            updateState { it.copy(ledger = it.ledger.remove(commandId))
                .withInteractionResponseError(runtimeId, request.requestId, L10n.tr("回答未发送，请检查连接后重试")) }
            return false
        }
        updateState { it.ledgerWritten(commandId, System.currentTimeMillis()) }
        return true
    }

    private fun trackCommand(commandId: String?, runtimeId: String, offlineError: String) {
        updateState { if (commandId == null) it.composerFailure(runtimeId, offlineError)
            else it.copy(pendingCommands = it.pendingCommands + (commandId to runtimeId)).composerFailure(runtimeId, "") }
    }

    private fun connect(
        credential: DeviceCredential,
        e2eOptions: E2eConnectOptions? = defaultE2eOptions(credential),
        pairingMode: Boolean = false,
    ) {
        // 配对进行中只允许配对那一次连接进来：自动重连进来会先 disconnect() 把配对连接掐掉。
        if (pairingAwaitingAccept && !pairingMode) return
        val options = e2eOptions
        if (options == null) {
            // 半配对残留：有中继凭据、却没有配对密钥（历史遗留，或上一次配对中途失败）。
            // 这种连接能连上中继，但永远没有加密通道，进程激活必然被拒。与其把人困在
            // 「已连接」的主界面里反复报同一句话，不如直接退回配对页说明原因。
            shouldConnect = false
            updateState { RemoteState(
                connection = RelayConnection.OFFLINE,
                feedback = FeedbackState().present(AppFeedback(FeedbackCondition.PAIRING.name, L10n.tr("这台手机的配对不完整"), FeedbackLevel.F4, FeedbackCondition.PAIRING, FeedbackAction.REPAIR)),
            ) }
            return
        }
        reconnectJob?.cancel()
        relayEventJob?.cancel()
        val currentGeneration = ++generation
        negotiatingDeviceFeatures = false
        remoteDesktop.hostSupportsP2pV2 = null
        lastRequestedFeatures = lastRequestedFeatures - HOST_FEATURE_P2P_V2
        browserPreview.resetConnection()
        imageThumbnails.resetConnection()
        if (!pairingMode && shouldConnect) {
            remoteDesktop.onTransportRehandshaking()
        } else {
            remoteDesktop.onConnectionReset()
        }
        updateState { cur ->
            cur.copy(
                supportsRemoteDesktop = false,
                supportsDesktopNotifications = false,
                desktopCapabilitiesConfirmed = false,
                lastConfirmedRemoteDesktop = cur.confirmedRemoteDesktopAvailability()
                    ?: RemoteDesktopCapabilityStore.read(application, hostId),
            )
        }
        val filteredReady = java.util.concurrent.atomic.AtomicReference<String?>(null)
        val e2eOrderLock = Any()
        var pendingE2eStateJob: Job? = null
        val transportResetEpoch = java.util.concurrent.atomic.AtomicLong(0L)
        var stopReconnectOnClose = false
        // Relay closes immediately after protocol.error; the async reducer may run after onClosed.
        val protocolVersionMismatch = AtomicBoolean(false)
        // 入站帧按 channel 分三条通道（见 `InboundFrameLanes` 与 ADR-0040）。
        //
        // 以前这里是一条**无界** FIFO，文本帧与二进制分片挤在一起按到达顺序消费：分片落盘比网络
        // 慢，控制帧就排在积压后面（ADR-0010）；而文本面本身也没有上界——2026-10-23 的真机堆转储
        // 里同一条队列留下 5,238 个未消费帧、42MB payload，进程反复 OOM。现在控制面必须送达，会话
        // 面与分片各有预算，超了丢最旧并由消费侧补一次同步。
        //
        // 二进制分片仍然与文本帧分享同一条消费循环（不是各自的协程）：`artifact.started` 必须
        // 先于依赖它的分片生效。拆开优先级本身就保证了这一点——`started` 走控制面，永远先走。
        val lanes = InboundFrameLanes()
        relayEventJob = scope.launch(Dispatchers.IO) {
            while (currentGeneration == generation) {
                // ⓪ 先结清上一轮丢弃的帧：会话面要补同步，控制面要断开重连（ADR-0040 §4/§5）。
                val overflow = lanes.drainOverflow()
                if (overflow.any) handleInboundOverflow(overflow, currentGeneration)
                val frame = lanes.takeNext()
                if (frame == null) {
                    if (!lanes.awaitWork()) break
                    continue
                }
                if (frame is InboundFrameLanes.BinaryFrame) {
                    runCatching { processArtifactChunk(frame.payload) }.onFailure { error ->
                        val transfer = runCatching { decodeArtifactChunkFrame(frame.payload).transferId }.getOrNull()
                        Log.w(RELOAD_TRACE_TAG, "download.chunk_rejected transferId=$transfer cause=${error.javaClass.simpleName}")
                        if (transfer != null) updateState { it.copy(downloads = it.downloads.mapValues { (_, task) ->
                            if (task.transferId == transfer && task.status in setOf("downloading", "paused", "queued"))
                                task.copy(status = "failed", error = L10n.tr("下载内容校验失败，请重试")) else task }) }
                    }
                    continue
                }
                // 走到这里只可能是交互帧：分片在上面那条分支就 `continue` 了。
                val interactive = frame as InboundFrameLanes.InteractiveFrame
                var payload = interactive.payload
                val interactiveChannel = interactive.channel
                var incomingMessage = runCatching { messageJson.parseToJsonElement(payload).jsonObject }.getOrNull()
                if (interactiveChannel != null && incomingMessage != null && consumeExternalImport(incomingMessage)) continue
                if (interactiveChannel == "ctl" && currentGeneration == generation && incomingMessage != null && browserPreview.consume(incomingMessage)) continue
                if (interactiveChannel != null && currentGeneration == generation && incomingMessage != null && imageThumbnails.consume(incomingMessage)) continue
                if (interactiveChannel != null && currentGeneration == generation && incomingMessage != null &&
                    !incomingMessage.hasUnsupportedProtocolVersion()) {
                    val stageType = (incomingMessage["type"] as? JsonPrimitive)?.contentOrNull
                    if (stageType == "host.desktop.stage.launcher.state" ||
                        stageType == "host.desktop.stage.window.action.result" ||
                        stageType == "host.desktop.stage.text.commit.result" ||
                        stageType == "host.desktop.stage.menu.state" ||
                        stageType == "host.desktop.stage.menu.invoke.result" ||
                        stageType == "host.desktop.stage.event" ||
                        stageType == "host.desktop.stage.plugin.surface" ||
                        stageType == "host.desktop.stage.plugin.state"
                    ) {
                        remoteDesktop.consumeStageMessage(stageType, incomingMessage)
                        continue
                    }
                    if (remoteDesktop.consumeControlMessage(incomingMessage)) continue
                }
                if (interactiveChannel != null && incomingMessage != null && currentGeneration == generation &&
                    supportedProtocolVersion(incomingMessage["protocolVersion"]) != null) {
                    when ((incomingMessage["type"] as? JsonPrimitive)?.contentOrNull) {
                        "device.ready" -> {
                            if (interactiveChannel == "ctl" && incomingMessage["deviceId"] == JsonPrimitive(credential.deviceId)) {
                                browserPreview.authenticated(announcesFilePreview(incomingMessage, credential.deviceId),
                                    announcesFilePreview(incomingMessage, credential.deviceId, ChatFilePreview.NATIVE_FEATURE))
                                imageThumbnails.authenticated(announcesFilePreview(incomingMessage, credential.deviceId, ChatImageThumbnails.FEATURE))
                            }
                        }
                        "host.resources.snapshot" -> {
                            val snapObj = incomingMessage["snapshot"] as? JsonObject
                            if (snapObj != null) {
                                val parsed = parseHostResourceSnapshot(snapObj)
                                updateState { it.copy(hostResourceSnapshot = parsed, hostResourcesLoading = false, hostResourceError = null) }
                            } else {
                                updateState { it.copy(hostResourcesLoading = false) }
                            }
                            continue
                        }
                        "host.resources.result" -> {
                            val snapObj = incomingMessage["snapshot"] as? JsonObject
                            val ok = (incomingMessage["ok"] as? JsonPrimitive)?.booleanOrNull ?: true
                            val err = if (!ok) (incomingMessage["error"] as? JsonPrimitive)?.contentOrNull ?: L10n.tr("操作未完成，请稍后重试") else null
                            updateState {
                                it.copy(
                                    hostResourceSnapshot = snapObj?.let(::parseHostResourceSnapshot) ?: it.hostResourceSnapshot,
                                    hostResourceActionBusy = false,
                                    hostResourcesLoading = false,
                                    hostResourceError = err,
                                )
                            }
                            continue
                        }
                        "host.shared_workspace.roots.result" -> {
                            val ok = (incomingMessage["ok"] as? JsonPrimitive)?.booleanOrNull ?: false
                            val reqId = (incomingMessage["requestId"] as? JsonPrimitive)?.contentOrNull
                            if (reqId != null && sharedWorkspaceRootsReqId == reqId) {
                                sharedWorkspaceRootsReqId = null
                            }
                            if (ok) {
                                val roots = parseSharedWorkspaceRoots(incomingMessage)
                                updateState { it.copy(sharedWorkspaceRoots = roots) }
                            }
                            continue
                        }
                        "host.shared_workspace.list.result" -> {
                            val listing = incomingMessage
                            updateState { it.finishSharedWorkspaceList(listing) }
                            continue
                        }
                        "voice.workspace.result" -> {
                            val files = (incomingMessage["files"] as? kotlinx.serialization.json.JsonArray)
                                ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty) }
                                .orEmpty()
                            val branches = (incomingMessage["branches"] as? kotlinx.serialization.json.JsonArray)
                                ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty) }
                                .orEmpty()
                            val pm = (incomingMessage["packageManager"] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty)
                            val ctx = OrbisVoiceWorkspaceContext(files = files, branches = branches, packageManager = pm)
                            val targetRuntimeId = (incomingMessage["runtimeId"] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty)
                            updateState { state ->
                                if (targetRuntimeId != null) {
                                    state.copy(voiceWorkspaceContexts = state.voiceWorkspaceContexts + (targetRuntimeId to ctx))
                                } else {
                                    state.copy(aggregateVoiceWorkspaceContext = ctx)
                                }
                            }
                            continue
                        }
                        "host.shared_workspace.read_file.result" -> {
                            val reqId = (incomingMessage["requestId"] as? JsonPrimitive)?.contentOrNull
                            if (reqId != null && reqId.startsWith("sw-res-")) {
                                val pending = sharedWorkspaceResourcePending.remove(reqId)
                                if (pending != null) {
                                    val (cacheKey, callback) = pending
                                    val parsed = parseSharedWorkspaceFileContent(incomingMessage)
                                    val result = when {
                                        parsed == null -> SharedWorkspaceResourceFetchResult.Error(
                                            (incomingMessage["error"] as? JsonPrimitive)?.contentOrNull,
                                        )
                                        parsed.tooLarge -> SharedWorkspaceResourceFetchResult.TooLarge(parsed.sizeBytes)
                                        else -> {
                                            val bytes = parsed.decodedBytes()
                                            if (bytes != null) {
                                                val mime = parsed.mimeType?.takeIf { it.isNotBlank() }
                                                    ?: guessSharedWorkspaceMimeType(parsed.name)
                                                putSharedWorkspaceResourceCache(cacheKey, bytes, mime)
                                                SharedWorkspaceResourceFetchResult.Loaded(bytes, mime)
                                            } else {
                                                SharedWorkspaceResourceFetchResult.Error(null)
                                            }
                                        }
                                    }
                                    callback(result)
                                }
                                continue
                            }
                            if (reqId != null && reqId.startsWith("sw-thumb:")) {
                                val thumbKey = reqId.removePrefix("sw-thumb:")
                                synchronized(sharedWorkspaceThumbLock) { sharedWorkspaceThumbActive.remove(thumbKey) }
                                val parsed = parseSharedWorkspaceFileContent(incomingMessage)
                                val bmp = parsed?.takeIf { !it.tooLarge }?.decodedBytes()?.let { downsampleSharedWorkspaceThumbnail(it, 220) }
                                if (bmp != null) {
                                    updateState { prev ->
                                        val nextMap = LinkedHashMap(prev.sharedWorkspaceThumbnails)
                                        if (!nextMap.containsKey(thumbKey)) {
                                            synchronized(sharedWorkspaceThumbOrder) {
                                                sharedWorkspaceThumbOrder.addLast(thumbKey)
                                                while (sharedWorkspaceThumbOrder.size > 96) {
                                                    val evicted = sharedWorkspaceThumbOrder.removeFirst()
                                                    nextMap.remove(evicted)
                                                }
                                            }
                                        }
                                        nextMap[thumbKey] = bmp
                                        prev.copy(sharedWorkspaceThumbnails = nextMap)
                                    }
                                }
                                pumpSharedWorkspaceThumbnails()
                                continue
                            }
                            val activeReadReq = sharedWorkspaceReadReqId
                            if (reqId != null && activeReadReq != null && reqId != activeReadReq) continue
                            if (reqId == activeReadReq) sharedWorkspaceReadReqId = null
                            val parsed = parseSharedWorkspaceFileContent(incomingMessage)
                            if (parsed != null) {
                                updateState {
                                    it.copy(
                                        sharedWorkspacePreviewFile = parsed,
                                        sharedWorkspacePreviewLoading = false,
                                        sharedWorkspaceError = null,
                                    )
                                }
                            } else {
                                val err = (incomingMessage["error"] as? JsonPrimitive)?.contentOrNull ?: L10n.tr("文件暂无法预览")
                                updateState { it.copy(sharedWorkspacePreviewLoading = false, sharedWorkspaceError = err) }
                            }
                            continue
                        }
                        "host.shared_workspace.locate.result" -> {
                            val reqId = (incomingMessage["requestId"] as? JsonPrimitive)?.contentOrNull
                            val pending = sharedWorkspaceLocatePending
                            if (pending != null && reqId != null && reqId != pending.reqId) continue
                            if (pending == null || reqId == pending.reqId) sharedWorkspaceLocatePending = null
                            val parsed = parseSharedWorkspaceLocateResult(incomingMessage)
                            if (parsed.ok) {
                                val dirPath = parsed.directoryPath
                                    ?: (if (parsed.kind == "directory") parsed.resolvedPath else null)
                                    ?: mutableState.value.sharedWorkspaceCurrentPath
                                val resultSort = parsed.sort ?: mutableState.value.sharedWorkspaceSort
                                val isFile = parsed.kind == "file"
                                val resolvedFile = if (isFile) (parsed.resolvedPath ?: pending?.rawPath) else null
                                val shouldOpenPreview = isFile &&
                                    (pending?.openPreviewIfFile != false) &&
                                    parsed.entry?.previewKind != "none" &&
                                    !resolvedFile.isNullOrBlank()
                                updateState { prev ->
                                    val cache = if (dirPath.isNotEmpty()) {
                                        val map = LinkedHashMap(prev.sharedWorkspaceDirectoryCache)
                                        val key = sharedWorkspaceDirCacheKey(dirPath, resultSort)
                                        map.remove(key)
                                        map[key] = SharedWorkspaceDirectorySnapshot(
                                            dirPath,
                                            parsed.parentPath,
                                            parsed.entries,
                                            parsed.truncated,
                                            parsed.totalEntries,
                                        )
                                        while (map.size > 24) map.remove(map.keys.first())
                                        map
                                    } else prev.sharedWorkspaceDirectoryCache
                                    prev.copy(
                                        sharedWorkspaceListReqId = null,
                                        listedWorkspacePath = dirPath,
                                        sharedWorkspaceCurrentPath = dirPath,
                                        sharedWorkspaceParentPath = parsed.parentPath,
                                        sharedWorkspaceEntries = parsed.entries,
                                        sharedWorkspaceTruncated = parsed.truncated,
                                        sharedWorkspaceTotalEntries = parsed.totalEntries,
                                        sharedWorkspaceSearchQuery = "",
                                        sharedWorkspaceSort = resultSort,
                                        sharedWorkspaceDirectoryCache = cache,
                                        sharedWorkspaceHighlightedPath = resolvedFile,
                                        sharedWorkspaceLoading = false,
                                        sharedWorkspaceLoadingMore = false,
                                        sharedWorkspaceError = null,
                                        sharedWorkspaceLocateNotice = null,
                                        sharedWorkspacePreviewFile = null,
                                        sharedWorkspacePreviewLoading = shouldOpenPreview,
                                    )
                                }
                                if (shouldOpenPreview && !resolvedFile.isNullOrBlank()) {
                                    readSharedWorkspaceFile(resolvedFile)
                                }
                            } else if (!parsed.directoryPath.isNullOrBlank()) {
                                updateState {
                                    it.copy(
                                        sharedWorkspaceLoading = false,
                                        sharedWorkspaceLoadingMore = false,
                                        sharedWorkspacePreviewFile = null,
                                        sharedWorkspacePreviewLoading = false,
                                        sharedWorkspaceHighlightedPath = null,
                                        sharedWorkspaceError = null,
                                        sharedWorkspaceLocateNotice = L10n.tr("目录不存在，已定位到上一级"),
                                    )
                                }
                                listSharedWorkspace(parsed.directoryPath)
                            } else {
                                val err = parsed.error ?: L10n.tr("无法定位目标路径")
                                updateState {
                                    it.copy(
                                        sharedWorkspaceLoading = false,
                                        sharedWorkspaceLoadingMore = false,
                                        sharedWorkspacePreviewFile = null,
                                        sharedWorkspacePreviewLoading = false,
                                        sharedWorkspaceError = err,
                                    )
                                }
                            }
                            continue
                        }
                        "host.shared_workspace.dependencies.result" -> {
                            val reqId = (incomingMessage["requestId"] as? JsonPrimitive)?.contentOrNull
                            val activeDepReq = sharedWorkspaceDependenciesReqId
                            if (reqId != null && activeDepReq != null && reqId != activeDepReq) continue
                            if (reqId == activeDepReq) sharedWorkspaceDependenciesReqId = null
                            val parsed = parseSharedWorkspaceDependenciesResult(incomingMessage)
                            if (parsed.ok) {
                                updateState { prev ->
                                    prev.copy(
                                        sharedWorkspaceDependencies = parsed.dependencies,
                                        sharedWorkspaceDependenciesPath = parsed.path,
                                        sharedWorkspaceDependenciesTotalBytes = parsed.totalBytes,
                                        sharedWorkspaceDependenciesLoading = false,
                                    )
                                }
                            } else {
                                updateState { it.copy(sharedWorkspaceDependenciesLoading = false) }
                            }
                            continue
                        }
                        "host.shared_workspace.write_file.result" -> {
                            val reqId = (incomingMessage["requestId"] as? JsonPrimitive)?.contentOrNull
                            if (reqId != null && sharedWorkspaceMutateReqId == reqId) sharedWorkspaceMutateReqId = null
                            val ok = (incomingMessage["ok"] as? JsonPrimitive)?.booleanOrNull ?: false
                            val dirPath = (incomingMessage["directoryPath"] as? JsonPrimitive)?.contentOrNull ?: mutableState.value.sharedWorkspaceCurrentPath
                            val writtenPath = (incomingMessage["path"] as? JsonPrimitive)?.contentOrNull
                            if (ok) {
                                updateState {
                                    it.copy(
                                        sharedWorkspaceMutating = false,
                                        sharedWorkspaceHighlightedPath = writtenPath ?: it.sharedWorkspaceHighlightedPath,
                                        sharedWorkspaceError = null,
                                    )
                                }
                                if (dirPath.isNotEmpty()) {
                                    listSharedWorkspace(dirPath, mutableState.value.sharedWorkspaceSearchQuery)
                                }
                            } else {
                                val err = (incomingMessage["error"] as? JsonPrimitive)?.contentOrNull ?: L10n.tr("上传文件失败")
                                updateState { it.copy(sharedWorkspaceMutating = false, sharedWorkspaceError = err) }
                            }
                            continue
                        }
                        "host.shared_workspace.rename.result" -> {
                            val reqId = (incomingMessage["requestId"] as? JsonPrimitive)?.contentOrNull
                            if (reqId != null && sharedWorkspaceMutateReqId == reqId) sharedWorkspaceMutateReqId = null
                            val ok = (incomingMessage["ok"] as? JsonPrimitive)?.booleanOrNull ?: false
                            val oldPath = (incomingMessage["path"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                            val newPath = (incomingMessage["newPath"] as? JsonPrimitive)?.contentOrNull
                            if (ok) {
                                updateState {
                                    it.copy(
                                        sharedWorkspaceMutating = false,
                                        sharedWorkspaceHighlightedPath = newPath ?: it.sharedWorkspaceHighlightedPath,
                                        sharedWorkspaceError = null,
                                    )
                                }
                                val curDir = mutableState.value.sharedWorkspaceCurrentPath
                                if (curDir.isNotEmpty()) {
                                    listSharedWorkspace(curDir, mutableState.value.sharedWorkspaceSearchQuery)
                                }
                                if (mutableState.value.sharedWorkspacePreviewFile?.path == oldPath && !newPath.isNullOrEmpty()) {
                                    readSharedWorkspaceFile(newPath)
                                }
                            } else {
                                val err = (incomingMessage["error"] as? JsonPrimitive)?.contentOrNull ?: L10n.tr("重命名失败")
                                updateState { it.copy(sharedWorkspaceMutating = false, sharedWorkspaceError = err) }
                            }
                            continue
                        }
                    }
                }
                if (interactiveChannel != null && incomingMessage != null && incomingMessage.get("type")?.jsonPrimitive?.contentOrNull == "device.ready") {
                    // Ensure any preceding E2EE disconnect/reconnect transition queued from RelayClient
                    // has finished under relayStateLock before committing new negotiated capabilities.
                    val pendingE2eBarrier = synchronized(e2eOrderLock) { pendingE2eStateJob }
                    pendingE2eBarrier?.join()
                    if (currentGeneration != generation) continue
                    val readyResetEpoch = transportResetEpoch.get()
                    // Wait for the acknowledged view without tying negotiation to whether Gateway is online.
                    val fallback = "_orbisFilteredFallback" in incomingMessage
                    if (fallback && filteredReady.get() != payload) continue
                    val hostFeatureList = (incomingMessage["hostFeatures"] as? JsonArray)
                        .orEmpty()
                        .mapNotNull { (it as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull }
                    lastHostAdvertisedFeatures = hostFeatureList.toSet()
                    remoteDesktop.hostSupportsP2pV2 = HOST_FEATURE_P2P_V2 in lastHostAdvertisedFeatures
                    hostSupportsPromptSuggestions = DEVICE_FEATURE_PROMPT_SUGGESTIONS in lastHostAdvertisedFeatures
                    val allRequested = requestedAgentFeatures(incomingMessage)
                    val desiredFeatures = deviceAgentFeatures(incomingMessage).let { base ->
                        if ("device.features" in lastHostAdvertisedFeatures &&
                            HOST_FEATURE_DESKTOP_STAGE in lastHostAdvertisedFeatures &&
                            HOST_FEATURE_DESKTOP_STAGE !in base
                        ) {
                            base + HOST_FEATURE_DESKTOP_STAGE
                        } else {
                            base
                        }
                    }
                    if (allRequested.isNotEmpty()) {
                        lastRequestedFeatures = allRequested
                    } else if (desiredFeatures.isNotEmpty()) {
                        lastRequestedFeatures = desiredFeatures
                    }
                    if (remoteDesktop.hostSupportsP2pV2 != true) lastRequestedFeatures = lastRequestedFeatures - HOST_FEATURE_P2P_V2
                    val features = if (fallback) emptyList() else allRequested
                    if (features.isNotEmpty()) {
                        // RelayClient has already replied on the ready's own E2EE path. This
                        // timer only bounds how long the directory waits for the full view.
                        negotiatingDeviceFeatures = true
                        val frame = JsonObject(incomingMessage + ("_orbisFilteredFallback" to JsonPrimitive(true))).toString()
                        if (filteredReady.getAndSet(frame) == frame) continue
                        scope.launch {
                            delay(5_000)
                            if (currentGeneration == generation &&
                                transportResetEpoch.get() == readyResetEpoch &&
                                filteredReady.get() == frame
                            ) {
                                lanes.offer(frame, interactiveChannel)
                            }
                        }
                        continue
                    }
                    supportsCatalogScope = "session.catalog.scope.v1" in lastHostAdvertisedFeatures
                    val supportsResources = readyAdmitsHostResources(incomingMessage)
                    val supportsWorkspace = readyAdmitsSharedWorkspace(incomingMessage)
                    val hostOffersDesktop = HOST_FEATURE_REMOTE_DESKTOP in lastHostAdvertisedFeatures
                    val supportsDesktop = readyAdmitsRemoteDesktop(incomingMessage)
                    val supportsDesktopStage = readyAdmitsRemoteDesktopStage(incomingMessage)
                    val supportsDesktopStagePlugins = readyAdmitsRemoteDesktopStagePlugins(incomingMessage)
                    val supportsDesktopNotifications = readyAdmitsDesktopNotifications(incomingMessage)
                    val supportsDesktopHevc = readyAdmitsDesktopHevc(incomingMessage)
                    val supportsDesktopMomentum = readyAdmitsDesktopMomentum(incomingMessage)
                    val desktopConfirmed = supportsDesktop || !hostOffersDesktop
                    val supportsBot = readyAdmitsHostBot(incomingMessage)
                    val supportsBotConnectors = supportsBot && readyAdmitsHostBotConnectors(incomingMessage)
                    val supportsBotSchedules = supportsBot && readyAdmitsHostBotSchedules(incomingMessage)
                    var staleReady = false
                    relayStateLock.withLock {
                        if (currentGeneration != generation || transportResetEpoch.get() != readyResetEpoch) {
                            staleReady = true
                            return@withLock
                        }
                        filteredReady.set(null)
                        if (!fallback) negotiatingDeviceFeatures = false
                        remoteDesktop.setStageFeatureNegotiated(supportsDesktopStage)
                        remoteDesktop.setStagePluginsFeatureNegotiated(supportsDesktopStagePlugins)
                        remoteDesktop.setNotificationsFeatureNegotiated(supportsDesktopNotifications)
                        remoteDesktop.setHevcFeatureNegotiated(supportsDesktopHevc)
                        remoteDesktop.setMomentumFeatureNegotiated(supportsDesktopMomentum)
                        if (supportsDesktop) {
                            negotiatedDesktopGeneration.set(currentGeneration)
                            RemoteDesktopCapabilityStore.write(application, hostId, true)
                        } else if (!hostOffersDesktop) {
                            negotiatedDesktopGeneration.set(0)
                            RemoteDesktopCapabilityStore.write(application, hostId, false)
                        } else {
                            negotiatedDesktopGeneration.set(0)
                        }
                        updateState {
                            it.copy(
                                supportsHostResources = supportsResources,
                                supportsSharedWorkspace = supportsWorkspace,
                                supportsRemoteDesktop = supportsDesktop,
                                supportsDesktopNotifications = supportsDesktopNotifications,
                                desktopCapabilitiesConfirmed = desktopConfirmed,
                                lastConfirmedRemoteDesktop = when {
                                    supportsDesktop -> true
                                    !hostOffersDesktop -> false
                                    else -> it.lastConfirmedRemoteDesktop
                                },
                                supportsHostBot = supportsBot,
                                supportsHostBotConnectors = supportsBotConnectors,
                                supportsHostBotSchedules = supportsBotSchedules,
                            )
                        }
                        if (!supportsDesktop) remoteDesktop.onConnectionReset()
                    }
                    if (staleReady) continue
                    if (supportsBot) refreshHostBot()
                    val management = readyAdmitsAgentEnablement(incomingMessage)
                    if (management) {
                        val scoped = readyAdmitsAgentDialReview(incomingMessage)
                        updateState { it.copy(agentEnablementAvailable = true, agentDial = it.agentDial.copy(scoped = scoped)) }
                        if (!mutableState.value.agentDial.synchronized && mutableState.value.agentDial.notice?.status != "readFailed") refreshAgentEnablement()
                    } else updateState { it.copy(agentEnablementAvailable = false, agentEnablementRevision = null,
                        agentEnablementRows = emptyList(), agentDial = AgentDialSync()) }
                    if (readyAdmitsAgentExtensions(incomingMessage)) {
                        updateState { it.copy(agentExtensions = it.agentExtensions.copy(available = true)) }
                        if (mutableState.value.agentExtensions.snapshot == null && mutableState.value.agentExtensions.requestId == null) refreshAgentExtensions()
                    } else updateState { it.copy(agentExtensions = AgentExtensionsSync()) }
                    expectedMessageDisplayVersion = when {
                        MESSAGE_RENDER_FEATURE !in deviceAgentFeatures(incomingMessage) -> LEGACY_DISPLAY_PROJECTION_VERSION
                        incomingMessage.containsKey("dshDesktop") -> DISPLAY_PROJECTION_VERSION
                        else -> null  // The capability response may still be in flight.
                    }
                }
                val botMsg = incomingMessage
                if (interactiveChannel != null && botMsg != null && currentGeneration == generation) {
                    val msgType = (botMsg["type"] as? JsonPrimitive)?.contentOrNull
                    // Consume even expired Bot errors so they never reach the generic session error handler.
                    if ((msgType == "host.bot.snapshot" || msgType == "host.bot.result" || botMsg.isTrackedBotError()) &&
                        !botMsg.hasUnsupportedProtocolVersion()) {
                        var selectedBotRt: String? = null
                        var refreshControls: String? = null
                        var shouldDeselectOldBot = false
                        val fallbackErr = L10n.tr("唤醒 Bot 失败，请重试")
                        updateState { cur ->
                            val reduced = botRequests.receive(cur, botMsg, selectedBotId, fallbackErr) { opening ->
                                if (opening.accepts(botMsg, openingDraft(opening.botId))) saveOpeningDraft(opening.botId, "")
                            }
                            if (reduced != null) {
                                if (!reduced.nextSelectedBotId.isNullOrBlank()) selectedBotId = reduced.nextSelectedBotId
                                selectedBotRt = reduced.selectRuntimeId
                                shouldDeselectOldBot = reduced.deselectOldBot
                                val baseNext = reduced.nextState
                                refreshControls = baseNext.botControlsRefreshTarget(cur)
                                when {
                                    reduced.selectRuntimeId != null -> {
                                        val cleaned = if (baseNext.selectedRuntimeId != reduced.selectRuntimeId) {
                                            baseNext.clearInteractionOutcome(baseNext.selectedRuntimeId)
                                        } else baseNext
                                        cleaned.copy(
                                            selectedRuntimeId = reduced.selectRuntimeId,
                                            selectedOfflineSessionId = null,
                                        )
                                    }
                                    reduced.deselectOldBot -> baseNext.clearInteractionOutcome(baseNext.selectedRuntimeId).copy(
                                        selectedRuntimeId = null,
                                        selectedOfflineSessionId = null,
                                    )
                                    else -> baseNext
                                }
                            } else cur
                        }
                        refreshControls?.let { refreshAgentModel(it, force = true) }
                        if (selectedBotRt != null) {
                            browserPreview.close()
                            selectRuntime(selectedBotRt)
                        } else if (shouldDeselectOldBot) {
                            browserPreview.close()
                            selectRuntime(null)
                        }
                        continue
                    }
                }
                if (interactiveChannel != null && incomingMessage != null) {
                    val settingsType = (incomingMessage["type"] as? JsonPrimitive)?.contentOrNull
                    val id = (incomingMessage["requestId"] as? JsonPrimitive)?.contentOrNull
                    if (settingsType == "agent.enablement.snapshot" || settingsType == "agent.enablement.result") {
                        receiveAgentEnablement(incomingMessage); continue
                    }
                    if (settingsType == "agent.enablement.review" || settingsType == "protocol.error" && id?.startsWith("agent-enablement:") == true) {
                        receiveAgentDialRejection(incomingMessage); continue
                    }
                    if (settingsType == "agent.extensions.snapshot" || settingsType == "agent.extensions.result") {
                        receiveAgentExtensions(incomingMessage); continue
                    }
                    if (settingsType == "protocol.error" && id?.startsWith("agent-extensions:") == true) {
                        receiveAgentExtensionsError(incomingMessage); continue
                    }
                    if (settingsType == "protocol.error" && id?.startsWith(WORKBENCH_CLOSE_PREFIX) == true) {
                        updateState { it.finishWorkbenchClose(id, selectedBotId) }
                        continue
                    }
                    if (settingsType == "protocol.error" && id?.startsWith(BOT_FOLDER_REQUEST_PREFIX) == true) {
                        val error = (incomingMessage["message"] as? JsonPrimitive)?.contentOrNull
                        updateState { it.finishBotFolderSave(id, selectedBotId, error = error) }
                        continue
                    }
                }
                if (interactiveChannel != null && incomingMessage != null && incomingMessage.get("type")?.jsonPrimitive?.contentOrNull in setOf("agent.menu.options.page", "protocol.error") && menuOptions.owns(incomingMessage)) {
                    menuOptions.consume(incomingMessage, messageJson)?.let { result ->
                        result.next?.let(::sendMenuOptionRequest)
                        if (result.error != null) updateState { it.copy(menuOptionErrors = it.menuOptionErrors + (result.runtimeId + ":" + result.name to L10n.tr("命令选项读取失败，请重新打开菜单"))) }
                        if (result.options != null) updateState { state ->
                            val capabilities = state.capabilities[result.runtimeId] ?: return@updateState state
                            val commands = capabilities.commands.map { command ->
                                if (command.name == result.name && command.argument?.optionCatalog?.id == result.catalogId)
                                    command.copy(argument = command.argument.copy(options = result.options)) else command
                            }
                            state.copy(capabilities = state.capabilities + (result.runtimeId to capabilities.copy(commands = commands)), menuOptionErrors = state.menuOptionErrors - (result.runtimeId + ":" + result.name))
                        }
                    }
                    continue
                }
                if (incomingMessage?.get("type")?.jsonPrimitive?.contentOrNull == "session.launch.result" && !incomingMessage.hasUnsupportedProtocolVersion()) {
                    if (interactiveChannel != null) receiveConfiguredLaunchResult(incomingMessage, currentGeneration)
                    continue
                }
                val incomingRead = incomingMessage?.get("requestId")?.jsonPrimitive?.contentOrNull?.let { mutableState.value.agentStateReads[it] }
                if (interactiveChannel != null && incomingMessage != null && catalogReads.consume(incomingMessage)) {
                    if (catalogReads.supported) {
                        catalogPageWanted = false; catalogPageJob?.cancel()
                        updateState { it.copy(agentCatalogRangeRequest = null) }
                    }
                    continue
                }
                if (interactiveChannel != null && historyInterest.consume(
                        incomingMessage?.get("requestId")?.jsonPrimitive?.contentOrNull,
                        incomingMessage?.get("type")?.jsonPrimitive?.contentOrNull == "session.history.interest.result" &&
                            incomingMessage["accepted"]?.jsonPrimitive?.booleanOrNull == true)) {
                    // FT-G12-RESUME-01: resume only the acknowledged current target.
                    // A source demand survives an older preview; prefetch cannot overtake it.
                    val current = mutableState.value
                    val runtime = visibleHistoryRuntimeId?.takeIf { it == current.selectedRuntimeId }
                        ?.let(current.runtimes::get)?.takeIf { it.sessionId != null }
                    if (historyWindowSupported && current.e2eReady && current.selectedOfflineSessionId == null &&
                        runtime != null && historyInterest.confirms("${runtime.runtimeId}\u0000${runtime.sessionId}")) {
                        historyReconcileSchedule(runtime.runtimeId).started(System.currentTimeMillis())
                        cancelAutomaticHistoryReads(runtime.runtimeId)
                        refreshRuntime(runtime.runtimeId, resumedHistorySession = runtime.sessionId)
                    }
                    continue
                }
                if (interactiveChannel != null && historyWindowRequestId != null && incomingMessage?.get("requestId")?.jsonPrimitive?.contentOrNull == historyWindowRequestId) {
                    historyWindowSupported = incomingMessage?.get("type")?.jsonPrimitive?.contentOrNull == "session.history.capabilities" &&
                        incomingMessage?.get("format")?.jsonPrimitive?.contentOrNull == "v1" &&
                        incomingMessage?.get("maxPageBytes")?.jsonPrimitive?.intOrNull == 65536
                    processFoldSupported = historyWindowSupported &&
                        incomingMessage?.get("processFold")?.jsonPrimitive?.contentOrNull == "v1"
                    historyWindowRequestId = null
                    sendHistoryInterest()
                    continue
                }
                if (interactiveChannel != null && incomingMessage != null && incomingRead?.needsLegacyRetry(incomingMessage) == true) {
                    if (incomingRead.stateFormat == "compact-v2") preferDeltaState = false else preferCompactState = false
                    if (incomingRead.scope == "host") refreshHostModel(force = true)
                    else incomingRead.runtimeId?.let { refreshAgentModel(it, force = true) }
                    continue
                }
                if (incomingRead?.stateFormat == "compact-v2" && incomingMessage?.get("type")?.jsonPrimitive?.contentOrNull == "agent.state.snapshot" && incomingMessage["error"] == null) {
                    val expanded = StateDeltas.expand(incomingMessage, mutableState.value.agentStateSnapshots[incomingRead.key])
                    if (expanded == null) {
                        if (incomingRead.scope == "host") refreshHostModel(force = true)
                        else incomingRead.runtimeId?.let { refreshAgentModel(it, force = true) }
                        continue
                    }
                    incomingMessage = expanded; payload = expanded.toString()
                }
                val wireRuntime = incomingMessage?.get("runtimeId")?.jsonPrimitive?.contentOrNull
                val wirePrevious = wireRuntime?.let { mutableState.value.conversations[it] }
                if (incomingMessage?.containsKey("sharedContent") == true) {
                    val expanded = sharedSessionContent.expand(incomingMessage, wirePrevious?.sourceEpoch, wirePrevious?.sourceSeq ?: -1)
                    if (expanded == null) {
                        if (wireRuntime != null) {
                            val syncId = incomingMessage["event"]?.jsonObject?.get("syncId")?.jsonPrimitive?.contentOrNull
                            if (syncId != null) relay.acknowledgeSessionSnapshot(wireRuntime, syncId, "rejected")
                            updateState { state -> state.copy(sessionSyncRequests = state.sessionSyncRequests + wireRuntime,
                                conversations = state.conversations + (wireRuntime to (state.conversations[wireRuntime] ?: RuntimeConversation())
                                    .copy(forceSourceSnapshot = true, isChatSyncing = true))) }
                        }
                        continue
                    }
                    incomingMessage = expanded; payload = expanded.toString()
                }
                val sessionEvent = runCatching {
                    incomingMessage?.takeIf { it["type"]?.jsonPrimitive?.contentOrNull == "runtime.event" }
                        ?.get("event")?.jsonObject
                }.getOrNull()
                if (sessionEvent?.get("type")?.jsonPrimitive?.contentOrNull == "session.snapshot") {
                    // 单帧失败不能让消费协程死掉（scope 里的未捕获异常会崩进程）。
                    runCatching {
                        handleSessionSnapshotPayload(payload, currentGeneration, interactive.payload.toByteArray(Charsets.UTF_8).size)
                        if (incomingMessage != null && wireRuntime != null) {
                            val applied = mutableState.value.conversations[wireRuntime]
                            if (applied != null && applied.revision != wirePrevious?.revision)
                                sharedSessionContent.remember(incomingMessage, applied.sourceEpoch, applied.sourceSeq)
                        }
                    }
                        .onFailure { error ->
                            Log.e(RELOAD_TRACE_TAG, "frame.snapshot_failed ${error::class.simpleName}: ${error.message}")
                        }
                } else if (sessionEvent?.get("type")?.jsonPrimitive?.contentOrNull == "session.process.page") {
                    runCatching {
                        handleSessionProcessPagePayload(payload, currentGeneration)
                    }.onFailure { error ->
                        Log.e(RELOAD_TRACE_TAG, "frame.process_page_failed ${error::class.simpleName}: ${error.message}")
                    }
                } else {
                    var archiveChanged = false
                    var deviceReadyArrived = false
                    relayStateLock.withLock {
                        if (currentGeneration != generation) return@withLock
                        val previous = mutableState.value
                        val committedBatch = if (sessionEvent?.get("type")?.jsonPrimitive?.contentOrNull == "session.patch") {
                            val patch = runCatching { messageJson.decodeFromJsonElement<SessionPatch>(sessionEvent) }.getOrNull()
                            val runtimeId = incomingMessage?.get("runtimeId")?.jsonPrimitive?.contentOrNull
                            val pairedDevice = device
                            if (patch != null && runtimeId != null && pairedDevice != null &&
                                previous.ownsSessionPatch(runtimeId, patch)
                            ) {
                                runCatching {
                                    val owner = previous.runtimes[runtimeId]
                                    prepareSessionCache(pairedDevice, patch.sessionId, owner?.agentKind, owner?.codexCatalogId)
                                    ingestSessionPatch(sessionGraphStore, pairedDevice, runtimeId, patch,
                                        currentState = { mutableState.value },
                                        connectionCurrent = { currentGeneration == generation && device == pairedDevice && shouldConnect })
                                }.getOrElse { error ->
                                    val failure = L10n.tr("会话历史缓存写入失败：{0}", error.message ?: L10n.tr("未知错误"))
                                    updateState { latest -> latest.copy(
                                        sessionSyncFailures = latest.sessionSyncFailures + (runtimeId to failure),
                                        conversations = latest.conversations + (runtimeId to
                                            (latest.conversations[runtimeId] ?: RuntimeConversation()).copy(chatSyncError = failure)),
                                    ) }
                                    return@withLock
                                } ?: return@withLock
                            } else null
                        } else null
                        val artifactResult = runCatching { processArtifactPayload(payload) }
                        runCatching { incomingMessage?.let { reducer.reduce(previous, payload, it, committedBatch, channel = interactiveChannel) }
                            ?: reducer.reduce(previous, payload, committedBatch, channel = interactiveChannel) }
                            .onFailure { error ->
                                // reducer 抛异常过去是**静默吞掉**的：界面会永远停在「正在连接」，
                                // 而现场没有任何线索。宁可吵也不能哑。
                                Log.e(RELOAD_TRACE_TAG, "reducer.failed ${error::class.simpleName}: ${error.message}", error)
                            }
                            .onSuccess { reduced ->
                                val message = incomingMessage
                                val messageType = message?.get("type")?.jsonPrimitive?.contentOrNull
                                val protocolCode = message?.get("code")?.jsonPrimitive?.contentOrNull
                                val failedCommand = sessionEvent?.takeIf {
                                    it["type"]?.jsonPrimitive?.contentOrNull == "command.result" &&
                                        it["ok"]?.jsonPrimitive?.booleanOrNull == false
                                }
                                val rejectedCommandId = (if (messageType == "protocol.error") message else failedCommand)
                                    ?.get("commandId")?.jsonPrimitive?.contentOrNull
                                val rejectedProcessExpand = rejectedCommandId?.let(pendingProcessExpands::remove)
                                val rejectedProcessReason = if (rejectedProcessExpand != null) {
                                    (if (messageType == "protocol.error") message?.get("message")?.jsonPrimitive?.contentOrNull
                                    else failedCommand?.get("error")?.jsonPrimitive?.contentOrNull)
                                        ?.takeIf { it.isNotBlank() } ?: L10n.tr("步骤读取请求发送失败，请重试")
                                } else null
                                val syncErrorCode = protocolCode?.takeIf { it.startsWith("session_sync_") }
                                    ?: failedCommand?.get("error")?.jsonPrimitive?.contentOrNull
                                        ?.takeIf { it.startsWith("session_sync_") }
                                if (syncErrorCode != null) {
                                    val commandId = (if (messageType == "protocol.error") message else failedCommand)
                                        ?.get("commandId")?.jsonPrimitive?.contentOrNull
                                    val pending = commandId?.let(previous.sessionSyncCommands::get)
                                    Log.w(RELOAD_TRACE_TAG, "session.sync.rejected code=$syncErrorCode command=$commandId " +
                                        "syncId=${pending?.syncId} runtimeId=${pending?.runtimeId} range=${pending?.range} " +
                                        "pending=${previous.sessionSyncCommands.size} channel=$interactiveChannel")
                                }
                                if (interactiveChannel != null && messageType == "provider.changed") {
                                    val kind = message["kind"]?.jsonPrimitive?.contentOrNull
                                    if (kind != null && kind in DIAL_PROVIDER_GROUPS && !reduced.agentProviders.hasActiveMutation) {
                                        scope.launch { refreshProviderModel() }
                                    }
                                    if (kind in setOf("pi", "codex", "dsh")) scope.launch { refreshSessions() }
                                }
                                if (interactiveChannel != null && messageType == "provider.result" && message?.get("notice")?.jsonPrimitive?.contentOrNull?.isNotBlank() == true) scope.launch { refreshSessions() }
                                val runtimeError = message?.get("event")?.jsonObject
                                    ?.takeIf { messageType == "runtime.event" }
                                    ?.takeIf { it["type"]?.jsonPrimitive?.contentOrNull == "runtime.error" }
                                archiveChanged = messageType == "session.archive.changed"
                                // SC91：被 reducer 丢弃的迟到回包只进诊断日志（F0）。
                                val staleReply = messageType in CONNECTION_OWNED_REPLIES ||
                                    messageType == "protocol.error" && isStaleConnectionError((message?.get("requestId") as? JsonPrimitive)?.contentOrNull, protocolCode)
                                if (staleReply) Log.i(RELOAD_TRACE_TAG, "relay.reply_dropped reason=stale type=$messageType " +
                                    "requestId=${(message?.get("requestId") as? JsonPrimitive)?.contentOrNull} code=$protocolCode")
                                if (message?.hasUnsupportedProtocolVersion() == true ||
                                    connectionRejectionStopsReconnect(protocolCode) ||
                                    runtimeError?.get("recoverable")?.jsonPrimitive?.contentOrNull == "false"
                                ) {
                                    stopReconnectOnClose = true
                                }
                                var next = reduced
                                val artifactFailure = artifactResult.exceptionOrNull()
                                val persistedDownloads = if (artifactFailure != null) artifactDownloadStore.load().associateBy(ArtifactDownload::taskId) else emptyMap()
                                if (artifactFailure == null) next.downloads
                                    .filter { (taskId, task) -> previous.downloads[taskId] != task }
                                    .values
                                    .forEach(artifactDownloadStore::register)
                                var downloadPathToSave: String? = null
                                updateState { latest ->
                                    if (messageType == "session.browse.result" &&
                                        (interactiveChannel == null || currentGeneration != generation || !latest.e2eReady || !shouldConnect))
                                        return@updateState latest
                                    // Only configured-ready (never a legacy activation receipt) can bind a configured launch.
                                    if (messageType == "session.activated" && message?.get("requestId")?.jsonPrimitive?.contentOrNull
                                            ?.let { configuredLaunchJournal.snapshot(it) != null } == true) return@updateState latest
                                    val rebased = if (latest === previous) next
                                        else incomingMessage?.let { reducer.reduce(latest, payload, it, committedBatch, channel = interactiveChannel) }
                                            ?: reducer.reduce(latest, payload, committedBatch, channel = interactiveChannel)
                                    val rebasedWithExpandRejection = if (rejectedProcessExpand != null && rejectedProcessReason != null) {
                                        val conv = rebased.conversations[rejectedProcessExpand.runtimeId]
                                        val activeSessionId = rebased.runtimeSessionViews[rejectedProcessExpand.runtimeId]?.sessionId
                                            ?: rebased.runtimes[rejectedProcessExpand.runtimeId]?.sessionId
                                        val sameOwner = currentGeneration == generation &&
                                            rejectedProcessExpand.connectionGeneration == generation &&
                                            activeSessionId == rejectedProcessExpand.sessionId
                                        if (conv != null) rebased.copy(
                                            conversations = rebased.conversations + (
                                                rejectedProcessExpand.runtimeId to conv.copy(
                                                    expandingProcessAnchors = conv.expandingProcessAnchors - rejectedProcessExpand.anchorEntryId,
                                                    processExpandErrors = if (sameOwner) {
                                                        conv.processExpandErrors + (rejectedProcessExpand.anchorEntryId to rejectedProcessReason)
                                                    } else conv.processExpandErrors,
                                                    revision = conv.revision + 1,
                                                )
                                            ),
                                        ) else rebased
                                    } else rebased
                                    downloadPathToSave = rebasedWithExpandRejection.lastDownloadBrowserPath?.takeIf { it != latest.lastDownloadBrowserPath }
                                    if (artifactFailure == null) rebasedWithExpandRejection else rebasedWithExpandRejection.copy(
                                        downloads = rebasedWithExpandRejection.downloads.mapValues { (taskId, task) -> persistedDownloads[taskId] ?: task },
                                        feedback = rebasedWithExpandRejection.feedback,
                                    )
                                }
                                downloadPathToSave?.let { path ->
                                    synchronized(downloadBrowserWriteLock) {
                                        if (shouldConnect) stores.downloadBrowserPaths.save(hostId, path)
                                    }
                                }
                                next = mutableState.value
                                if (interactiveChannel != null && messageType == "device.ready") scope.launch { recoverConfiguredLaunch() }
                                if (incomingRead?.scope == "host" && messageType == "agent.state.snapshot" &&
                                    incomingMessage?.get("scope")?.jsonPrimitive?.contentOrNull == "host" &&
                                    ((incomingMessage["domains"] as? JsonArray)?.any {
                                        (it as? JsonObject)?.get("domain")?.jsonPrimitive?.contentOrNull == "catalog"
                                    } == true || (incomingMessage["unchanged"] as? JsonArray)?.any {
                                        it.jsonPrimitive.contentOrNull == "catalog"
                                    } == true) &&
                                    next.agentStateSnapshots[incomingRead.key]?.let { snapshot ->
                                        snapshot.requestId == incomingMessage?.get("requestId")?.jsonPrimitive?.contentOrNull &&
                                            snapshot.error == null && "catalog" in snapshot.domains
                                    } == true) directoryReconcile.confirmed(System.currentTimeMillis())
                                if (interactiveChannel != null && messageType == "provider.result" &&
                                    previous.agentProviders.requestId != null &&
                                    previous.agentProviders.requestId == message?.get("requestId")?.jsonPrimitive?.contentOrNull &&
                                    previous.agentProviders.kind == message["kind"]?.jsonPrimitive?.contentOrNull &&
                                    next.agentProviders.requestId == null && next.agentProviders.error == null) {
                                    val providerHost = previous.hostId
                                    scope.launch {
                                        if (mutableState.value.agentProviders.pendingRemovals.isNotEmpty()) sendNextProviderRemoval(providerHost)
                                        else refreshProviderModel()
                                    }
                                }
                                previous.sessionSyncCommands.forEach { (id, pending) ->
                                    if (id !in next.sessionSyncCommands && sessionEvent?.get("type")?.jsonPrimitive?.contentOrNull in setOf("session.tools.page", "session.tools.patch")) {
                                        scope.launch(Dispatchers.IO) { relay.acknowledgeSessionSnapshot(pending.runtimeId, pending.syncId) }
                                    }
                                }
                                // Upload state is published after the reducer, through its own transforms.
                                runCatching { processUploadPayload(payload) }
                                    .onFailure { error -> Log.e(RELOAD_TRACE_TAG, "upload.payload_failed", error) }
                                if (previous.sessions != next.sessions) {
                                    scheduleSessionCatalogSave()
                                }
                                device?.let { pairedDevice ->
                                    val graphRuntimes = next.sessionSyncRequests.mapNotNull(next.runtimes::get)
                                    scheduleSessionGraphLoad(pairedDevice, graphRuntimes)
                                }
                                if (messageType == "device.ready" && interactiveChannel != null) {
                                    deviceReadyArrived = true
                                    if (previous.openClawNegotiated != next.openClawNegotiated) catalogReads.resetProjection()
                                }
                                if (next.connection == RelayConnection.ONLINE) reconnectDelayMs = 500
                                notifyNewInteractions(previous, next)
                            }
                            .onFailure { error ->
                                // 回归套路的入口：reduce 抛异常时只把这一帧丢掉，手机就此和电脑端
                                // 静默分叉（状态、消息都停在旧值）。错误必须留下可定位的痕迹。
                                Log.e(RELOAD_TRACE_TAG, "reduce.failed", error)
                                updateState { current -> current.connectionFailure(FeedbackLevel.F4, L10n.tr("无法读取电脑端消息，请更新手机和电脑端 Orbis"), FeedbackCondition.VERSION) }
                            }
                    }
                    if (incomingMessage != null && wireRuntime != null) {
                        val applied = mutableState.value.conversations[wireRuntime]
                        if (applied?.sourceEpoch != null && applied.sourceReady && applied.sourceSeq != wirePrevious?.sourceSeq)
                            historyReconcileSchedule(wireRuntime).confirmed(System.currentTimeMillis())
                        if (applied != null && applied.revision != wirePrevious?.revision)
                            sharedSessionContent.remember(incomingMessage, applied.sourceEpoch, applied.sourceSeq)
                    }
                    flushToolRequests()
                    // 只有 Host 的加密 device.ready 才触发刷新；Relay 的明文确认不携带会话目录。
                    // Host 已上线：自动拉一次全量会话索引刷新侧栏
                    // （spec §8 L1 的前提——手机得先知道有哪些会话可继续）。重连后也会重新拉。
                    if (deviceReadyArrived && currentGeneration == generation) {
                        if (mutableState.value.supportsRemoteDesktop && mutableState.value.e2eReady) {
                            remoteDesktop.onConnectionReady()
                        }
                        catalogReads.connect()
                        historyWindowSupported = false
                        processFoldSupported = false
                        pendingProcessExpands.clear()
                        historyInterest.reset()
                        historyWindowRequestId = connectionRequestId()
                        relay.sendDeviceMessage(buildJsonObject {
                            put("type", "session.history.capabilities.request"); put("protocolVersion", PROTOCOL_VERSION)
                            put("requestId", historyWindowRequestId!!)
                        })
                        menuOptions.cancel()
                        sharedSessionContent.clear()
                        preferCompactState = true
                        preferDeltaState = true
                        val application = application
                        val packageInfo = application.packageManager.getPackageInfo(application.packageName, 0)
                        val appVersion = packageInfo.versionName
                        if (!appVersion.isNullOrBlank()) {
                            relay.sendDeviceMessage(buildJsonObject {
                                put("type", "device.version.report")
                                put("protocolVersion", PROTOCOL_VERSION)
                                put("version", appVersion)
                                put("versionCode", androidx.core.content.pm.PackageInfoCompat.getLongVersionCode(packageInfo).toInt())
                            })
                        }
                    }
                    if (deviceReadyArrived && currentGeneration == generation &&
                        mutableState.value.sessionListRequests.isEmpty()
                    ) {
                        refreshSessions()
                        // 诊断目录只在连接建立时读一次：它是目录，不是需要跟帧的东西。
                        // 强制重读（force = true）：避免 onE2eStateChanged(true) 在协商前抢先注册的读订阅把协商后新 modelEpoch / supportsCatalogScope 的重读挡掉。
                        refreshHostModel(force = true)
                        mutableState.value.runtimes.keys.forEach { refreshAgentModel(it, force = true) }
                        autoResumeDownloads()
                    }
                    if (sessionEvent?.get("type")?.jsonPrimitive?.contentOrNull == "session.patch") forgetEvictedHistory()
                    if (archiveChanged && currentGeneration == generation && interactiveChannel != null) {
                        catalogReads.invalidate()
                        if (incomingMessage?.get("archived")?.jsonPrimitive?.booleanOrNull == true) {
                            mutableState.value.archiveSessionId(incomingMessage)?.let { id ->
                                withContext(Dispatchers.IO) { sessionGraphStore.clearSession(device, id) }
                            }
                        }
                        refreshSessions()
                    }
                    if (interactiveChannel != null && currentGeneration == generation) {
                        val onlineRuntime = incomingMessage?.get("runtime") as? JsonObject
                        val changedRuntimeId = onlineRuntime?.get("runtimeId")?.jsonPrimitive?.contentOrNull
                            ?: incomingMessage?.get("runtimeId")?.jsonPrimitive?.contentOrNull?.takeIf {
                                sessionEvent?.get("type")?.jsonPrimitive?.contentOrNull == "runtime.metadata"
                            }
                        changedRuntimeId?.let { refreshAgentModel(it) }
                        mutableState.value.agentCatalogRange?.let { catalogReads.sourceChanged(it.modelEpoch, it.revision) }
                        if (!catalogReads.supported && catalogVisible) catalogPageWanted = true
                        requestCatalogPage()
                    }
                    // 调度器故障不能拖垮整个帧消费循环：丢帧只该让这一轮重传，不该让 App 崩。
                    runCatching { syncPullSchedulers() }
                        .onFailure { Log.e(RELOAD_TRACE_TAG, "pull.sync_failed", it) }
                }
            }
        }
        updateState { it.copy(connection = RelayConnection.CONNECTING, pairingFailure = null) }
        relay.onLanEndpointsChanged = { endpoints ->
            if (currentGeneration == generation && pairing.lanEndpoints != endpoints) {
                // LAN addresses move when the Host restarts; a live connection keeps using the old
                // one until it falls back, so the store is the only place that must stay current.
                pairing = pairing.copy(lanEndpoints = endpoints)
                onPairingUpdated(pairing)
            }
        }
        // device.path（spec §14 B4）：Host 宣布当前路径，侧栏状态随它更新。
        relay.onPathChanged = { path, rttMs ->
            scope.launch {
                // WS callbacks race with device.ready/session reducers on IO. Without their lock,
                // a reducer's older snapshot can overwrite LAN with the previous Relay label.
                relayStateLock.withLock {
                    if (currentGeneration != generation) return@launch
                    val previousPath = mutableState.value.path
                    updateState { it.copy(path = path, pathRttMs = rttMs) }
                    val latest = mutableState.value
                    if ((previousPath == "p2p" || previousPath == "lan") && previousPath != path &&
                        latest.e2eReady && latest.connection == RelayConnection.ONLINE
                    ) {
                        for ((cmdId, pending) in latest.pendingDownloads) {
                            val task = latest.downloads[pending.taskId] ?: continue
                            if (task.status == "queued" && task.transferId == null && task.commandId == cmdId) {
                                when {
                                    task.sourcePath != null ->
                                        relay.downloadFile(pending.runtimeId, task.sourcePath, pending.offset, commandId = cmdId)
                                    task.sourceArtifactId != null ->
                                        relay.downloadArtifact(pending.runtimeId, task.sourceArtifactId, pending.offset, commandId = cmdId)
                                }
                            }
                        }
                        pullDownloads.onPathChanged()
                    }
                }
            }
        }
        // Transport callbacks share the reducer lock in strict causal FIFO order so a queued
        // re-handshake disconnect never overtakes a newer session's ready or wipes negotiated features.
        relay.onE2eStateChanged = { ready ->
            val resetEpochAtEvent = if (!ready) {
                negotiatedDesktopGeneration.set(0)
                filteredReady.set(null)
                negotiatingDeviceFeatures = false
                lastRequestedFeatures = lastRequestedFeatures - HOST_FEATURE_P2P_V2
                transportResetEpoch.incrementAndGet()
            } else {
                transportResetEpoch.get()
            }
            synchronized(e2eOrderLock) {
                val priorJob = pendingE2eStateJob
                val scheduledJob = scope.launch {
                    priorJob?.join()
                    var transitionedToReady = false
                    relayStateLock.withLock {
                        if (currentGeneration != generation) return@launch
                        if (ready && transportResetEpoch.get() != resetEpochAtEvent) return@launch
                        val wasReady = mutableState.value.e2eReady
                        transitionedToReady = ready && !wasReady
                        if (ready) handshakeStalled = false else {
                            expectedMessageDisplayVersion = null
                            browserPreview.resetConnection()
                            imageThumbnails.resetConnection()
                            remoteDesktop.onTransportRehandshaking()
                            resetSharedWorkspacePending(clearActiveThumbs = true)
                            notifier.clearLiveActivity(mutableState.value.hostId ?: hostId)
                        }
                        updateState { current ->
                            if (!ready) botRequests.reset()
                            (if (ready) current else current.markReconnecting()).copy(
                                e2eReady = ready,
                                botBusy = if (ready) current.botBusy else false,
                                botFolderSave = if (ready) current.botFolderSave else null,
                                sharedWorkspaceListReqId = if (ready) current.sharedWorkspaceListReqId else null,
                                listedWorkspacePath = if (ready) current.listedWorkspacePath else null,
                                sharedWorkspaceLoadingMore = if (ready) current.sharedWorkspaceLoadingMore else false,
                                supportsHostResources = if (ready) current.supportsHostResources else false,
                                supportsRemoteDesktop = if (ready && negotiatedDesktopGeneration.get() == currentGeneration) current.supportsRemoteDesktop else false,
                                supportsDesktopNotifications = if (ready && negotiatedDesktopGeneration.get() == currentGeneration) current.supportsDesktopNotifications else false,
                                desktopCapabilitiesConfirmed = if (ready && negotiatedDesktopGeneration.get() == currentGeneration) current.desktopCapabilitiesConfirmed else false,
                                supportsSharedWorkspace = if (ready) current.supportsSharedWorkspace else false,
                                supportsHostBotSchedules = if (ready) current.supportsHostBotSchedules else false,
                                sharedWorkspaceLoading = if (ready) current.sharedWorkspaceLoading else false,
                                sharedWorkspacePreviewLoading = if (ready) current.sharedWorkspacePreviewLoading else false,
                                sharedWorkspaceMutating = if (ready) current.sharedWorkspaceMutating else false,
                                sharedWorkspaceDependenciesLoading = if (ready) current.sharedWorkspaceDependenciesLoading else false,
                                hostResourcesLoading = if (ready) current.hostResourcesLoading else false,
                                hostResourceActionBusy = if (ready) current.hostResourceActionBusy else false,
                                hostResourceError = if (ready) current.hostResourceError else null,
                                connection = if (!ready && current.connection == RelayConnection.ONLINE) RelayConnection.RECONNECTING else current.connection,
                                feedback = if (ready) current.feedback
                                    .resolve(FeedbackCondition.COMPUTER_UNAVAILABLE.name)
                                    .resolve(FeedbackCondition.PAIRING.name)
                                    .resolve(FeedbackCondition.VERSION.name)
                                    .resolve(FeedbackCondition.OTHER.name)
                                    .resolve("computer-disabled") else current.feedback,
                                sessionListError = if (ready) null else current.sessionListError,
                            ).let { if (ready) it.ledgerOpenConnection() else it }
                        }
                    }
                    if (ready && transitionedToReady && transportResetEpoch.get() == resetEpochAtEvent) {
                        if (!mutableState.value.agentDial.synchronized) refreshAgentEnablement()
                        if (mutableState.value.agentExtensions.available && mutableState.value.agentExtensions.snapshot == null && mutableState.value.agentExtensions.requestId == null) refreshAgentExtensions()
                        flushReadySends()
                        autoResumeDownloads()
                        if (negotiatedDesktopGeneration.get() == currentGeneration && mutableState.value.supportsRemoteDesktop && !negotiatingDeviceFeatures) {
                            remoteDesktop.onConnectionReady()
                        }
                        // device.ready can be reduced before the handshake flips e2eReady (device order:
                        // device.ready, then e2e.hs.confirmed). That first path returns early because the
                        // model read needs an encrypted channel, so the committed-model read has to be
                        // retried here instead of waiting for a resumed 15s reconcile tick.
                        refreshHostModel()
                        mutableState.value.runtimes.keys.forEach { runtimeId -> refreshAgentModel(runtimeId) }
                    }
                }
                pendingE2eStateJob = scheduledJob
            }
        }
        relay.connect(
            credential,
            onMessage = message@{ payload, channel ->
                if (currentGeneration != generation) return@message
                if (payload.contains("protocol_version_mismatch")) {
                    val isMismatch = runCatching {
                        val message = messageJson.parseToJsonElement(payload).jsonObject
                        message["type"]?.jsonPrimitive?.contentOrNull == "protocol.error" &&
                            message["code"]?.jsonPrimitive?.contentOrNull == "protocol_version_mismatch"
                    }.getOrDefault(false)
                    if (isMismatch) {
                        protocolVersionMismatch.set(true)
                        updateState { it.connectionFailure(FeedbackLevel.F4, PROTOCOL_VERSION_MISMATCH_ERROR, FeedbackCondition.VERSION) }
                    }
                }
                // 队列关闭/溢出只说明这条连接正在收尾：重连是自动的，而 connection 已经切成
                // RECONNECTING 在界面上表达过了。以前这里往 error 里写「正在重新连接」，可
                // error 是模态框通道——于是一抖动就弹窗，用户点掉又弹，看起来就是「一直提示」。
                if (!lanes.offer(payload, channel)) {
                    Log.i(RELOAD_TRACE_TAG, "relay.frame_dropped cause=event_queue_closed kind=text")
                }
            },
            onBinaryMessage = binary@{ bytes ->
                if (currentGeneration != generation) return@binary
                if (!lanes.offerBulk(bytes)) {
                    Log.i(RELOAD_TRACE_TAG, "relay.frame_dropped cause=event_queue_closed kind=binary")
                }
            },
            onOpen = {
                if (currentGeneration == generation) {
                    updateState { it.copy(connection = RelayConnection.CONNECTING) }
                }
            },
            onClosed = closed@{ reason ->
                lanes.close()
                if (currentGeneration != generation) return@closed
                browserPreview.resetConnection()
                imageThumbnails.resetConnection()
                val terminalDisconnect =
                    protocolVersionMismatch.get() ||
                    reason == "protocol_version_mismatch" ||
                    pairingAwaitingAccept ||
                    !shouldConnect ||
                    stopReconnectOnClose
                if (terminalDisconnect) {
                    remoteDesktop.onConnectionReset()
                } else {
                    remoteDesktop.onTransportRehandshaking()
                }
                if (protocolVersionMismatch.get() || reason == "protocol_version_mismatch") {
                    pairingAwaitingAccept = false
                    shouldConnect = false
                    updateState { it.copy(
                        connection = RelayConnection.OFFLINE,
                        deviceId = if (device == null) null else it.deviceId,
                        feedback = it.connectionFailure(FeedbackLevel.F4, PROTOCOL_VERSION_MISMATCH_ERROR, FeedbackCondition.VERSION).feedback,
                    ) }
                    return@closed
                }
                if (pairingAwaitingAccept) {
                    // 配对连接在 Host 的 pair-accept 到达之前就断了：这次配对没成。
                    // 不落盘、不进主界面，把人留在配对页重试。
                    pairingAwaitingAccept = false
                    shouldConnect = false
                    updateState { it.copy(
                        connection = RelayConnection.OFFLINE,
                        deviceId = null,
                        pairingFailure = L10n.tr("配对未完成，请确认电脑上的配对窗口仍打开后重试"),
                    ) }
                    return@closed
                }
                if (!shouldConnect) return@closed
                updateState { it.copy(path = null, pathRttMs = null) }
                val pausedDownloads = mutableState.value.downloads.mapValues { (_, task) ->
                    if (task.status in setOf("queued", "downloading")) {
                        task.copy(status = "paused", commandId = null, error = L10n.tr("连接已断开，可在重连后继续"))
                    } else task
                }
                pausedDownloads.values.forEach(artifactDownloadStore::register)
                if (stopReconnectOnClose) {
                    updateState { it.markReconnecting().copy(connection = RelayConnection.OFFLINE) }
                    return@closed
                }
                // Transport loss is expected to recover; keep the alert channel for
                // authentication, protocol, and other actionable failures.
                updateState { it.markReconnecting() }
                val immediateForegroundProbeDrop = !wasAppBackgrounded &&
                    reason?.startsWith("foreground_") == true
                scheduleReconnect(immediate = immediateForegroundProbeDrop)
            },
            // ★ 必须传：这是 E2E 材料（配对会话 / pskRoot 握手）进入连接的**唯一**入口。
            // 漏传的后果是静默且致命的——连接照常建立、device.authenticate 照常成功、中继照样回
            // device.ready（界面显示「已连接」），但 e2e == null，于是**配对帧与 HS1 一个都发不出去**，
            // 电脑侧永远收不到任何东西。Android 侧从 f822ef9 起一直漏了这一行，表现就是
            // 「每次都显示已连接，却永远无法配对/激活」。
            e2eOptions = options,
        )
        // 配对看门狗：配对连接建立后，若电脑迟迟不确认这次配对（pair-accept），必须有人说话。
        // 这段以前是空白——配对帧发出去没人应，APP 就安静地停在「已连接」，用户无从判断该干什么，
        // 排障时也看不到任何线索。真机联调正是卡死在这里。
        if (pairingMode) {
            scope.launch {
                delay(pairingAcceptTimeoutMs)
                if (currentGeneration != generation) return@launch
                if (!pairingAwaitingAccept) return@launch // 已被 pair-accept 解除 = 配对成功
                pairingAwaitingAccept = false
                shouldConnect = false
                relay.disconnect()
                updateState { it.copy(
                    connection = RelayConnection.OFFLINE,
                    deviceId = null,
                    pairingFailure = L10n.tr("配对未完成，请确认电脑上的配对窗口仍打开后重试"),
                ) }
            }
        }
        // 握手看门狗：中继认了这台手机（ONLINE 来自 Relay 的 device.ready）**不等于**电脑在听。
        // 电脑没回应 HS1 时，「已连接」会一直挂着，而进程激活只会报「没有加密通道」——
        // 用户看不出该干什么。这里在超时后主动点破，并给出唯一有效的出路（重新配对）。
        scope.launch {
            delay(e2eHandshakeTimeoutMs)
            if (currentGeneration != generation) return@launch
            // 配对阶段的连接本来就没有加密通道（通道要等配对成功、重连发 HS1 之后才有），
            // 别在这里误报「电脑没回应握手」。
            if (pairingMode || pairingAwaitingAccept) return@launch
            if (mutableState.value.connection != RelayConnection.ONLINE) return@launch
            if (relay.hasE2eChannel() || handshakeStalled) return@launch
            handshakeStalled = true
            updateState { it.connectionFailure(FeedbackLevel.F4, HANDSHAKE_STALLED_ERROR, FeedbackCondition.COMPUTER_UNAVAILABLE) }
        }
    }

    /**
     * Session snapshots cross the canonical store before replacing the stable projection. This
     * suspends the connection's single event consumer so later deltas cannot overtake the snapshot;
     * SQLite work still runs off the main thread because that consumer uses Dispatchers.IO.
     */
    private suspend fun handleSessionSnapshotPayload(payload: String, connectionGeneration: Int, responseBytes: Int) {
        val decoded = runCatching {
            val outer = messageJson.parseToJsonElement(payload).jsonObject
            val event = outer["event"]?.jsonObject ?: error("session_event_missing")
            val snapshot = messageJson.decodeFromJsonElement<SessionGraphSnapshot>(event)
            val runtimeId = outer["runtimeId"]?.jsonPrimitive?.contentOrNull
                ?: error("runtime_id_missing")
            val sequence = outer["sequence"]?.jsonPrimitive?.longOrNull
                ?: error("sequence_missing")
            Triple(runtimeId, snapshot, sequence)
        }.getOrNull() ?: return
        val (runtimeId, snapshot, sequence) = decoded
        updateState { state ->
            val commandId = state.sessionSyncCommands.entries.firstOrNull {
                it.value.runtimeId == runtimeId && it.value.syncId == snapshot.syncId && it.value.sessionId == snapshot.sessionId
            }?.key
            commandId?.let(state::recoverLateHistoryRead) ?: state
        }
        val initial = mutableState.value
        val pendingEntry = initial.sessionSyncCommands.entries.firstOrNull {
            it.value.runtimeId == runtimeId &&
                it.value.syncId == snapshot.syncId &&
                it.value.sessionId == snapshot.sessionId
        } ?: return
        val pendingCommandId = pendingEntry.key
        val pending = pendingEntry.value
        val responseTargetLeafId = snapshot.targetLeafId ?: snapshot.cursor.leafId
        val expectedResponseTarget = pending.requestTargetLeafId ?: pending.targetLeafId
        val pairedDevice = device ?: return
        Log.i(
            RELOAD_TRACE_TAG,
            "session.snapshot.received runtimeId=$runtimeId sessionId=${snapshot.sessionId} " +
                "pendingRange=${pending.range} snapshotRange=${snapshot.range ?: "<none>"} " +
                "syncId=${snapshot.syncId} entries=${snapshot.entries.size} " +
                "selection=${snapshot.selection} " +
                "complete=${snapshot.complete} status=${snapshot.rangeStatus ?: "<none>"} " +
                "recovery=${pending.sourceRecovery} sourceEpoch=${snapshot.source?.epoch} " +
                "sourceSeq=${snapshot.source?.seq} sourceReady=${snapshot.source?.ready} " +
                "inventoryComplete=${snapshot.checkpoint?.inventoryComplete}",
        )
        val probe = HistoryLoadProbe.start(
            initial.runtimes[runtimeId]?.agentKind ?: "unknown", snapshot.sessionId, snapshot.beforeEntryId, pending.range,
        )
        probe?.mark("snapshot_received", "entries=${snapshot.entries.size}")
        relayStateLock.withLock {
            probe?.mark("snapshot_lock_acquired")
            if (connectionGeneration != generation || device != pairedDevice || !shouldConnect) {
                return@withLock
            }
            if (expectedResponseTarget != null && expectedResponseTarget != responseTargetLeafId) {
                updateState { it.failSessionSync(pendingCommandId, L10n.tr("会话响应目标不匹配，请重试")) }
                return@withLock
            }
            if (pending.historyPrefetch != null && responseBytes > pending.historyPrefetch.nextMaxBytes) {
                updateState { it.failSessionSync(pendingCommandId, "history_window_byte_limit") }
                return@withLock
            }
            // Keep the ownership check and the SQLite transaction in the same critical
            // section as reducer state publication. Runtime metadata handlers use this lock,
            // so a branch/session change cannot happen between validation and persistence.
            probe?.mark("persist_begin")
            val persisted = runCatching {
                persistSessionSnapshot(
                    pairedDevice = pairedDevice,
                    connectionGeneration = connectionGeneration,
                    runtimeId = runtimeId,
                    commandId = pendingCommandId,
                    snapshot = snapshot,
                )
            }
            probe?.mark("persist_end", "result=${if (persisted.isSuccess) "ok" else "failed"}")
            val persistence = persisted.getOrNull()
            val committed = persistence?.let { CommittedSessionBatch(it.entries, it.display, it.foldedSpans) }
            val persistenceError = persisted.exceptionOrNull()
            val current = mutableState.value
            val stillPending = current.sessionSyncCommands.values.any {
                it.runtimeId == runtimeId &&
                    it.syncId == snapshot.syncId &&
                    it.sessionId == snapshot.sessionId
            }
            if (!stillPending) return@withLock
            if (persistence?.stale == true) {
                // The snapshot lost ownership while it was being persisted. It is neither a
                // display projection nor a canonical update; release it and request the
                // Runtime's current target again.
                val activeRuntime = current.runtimes[runtimeId]
                updateState { latest -> latest.copy(
                    pendingCommands = latest.pendingCommands - pendingCommandId,
                    sessionSyncCommands = latest.sessionSyncCommands - pendingCommandId,
                    sessionSyncRequests = if (latest.runtimes[runtimeId]?.sessionGraphSync == true)
                        latest.sessionSyncRequests + runtimeId else latest.sessionSyncRequests - runtimeId,
                    lastSequence = latest.lastSequence + (
                        "$runtimeId\u0000msg" to maxOf(latest.lastSequence["$runtimeId\u0000msg"] ?: -1L, sequence)
                    ),
                ) }
                activeRuntime?.let { scheduleSessionGraphLoad(pairedDevice, listOf(it)) }
                return@withLock
            }
            val persistenceMessage = persistenceError?.let { error ->
                L10n.tr("会话历史缓存写入失败：{0}", error.message ?: L10n.tr("未知错误"))
            }
            if (persistenceMessage != null) {
                updateState { latest -> latest.failSessionSync(pendingCommandId, persistenceMessage).copy(
                    lastSequence = latest.lastSequence + (
                        "$runtimeId\u0000msg" to maxOf(latest.lastSequence["$runtimeId\u0000msg"] ?: -1L, sequence)
                    ),
                ) }
                return@withLock
            }
            val previous = current
            var next = current
            updateState { latest ->
                runCatching { reducer.reduce(latest, payload, committed) }
                    .getOrElse { latest.conversationFailure(latest.selectedRuntimeId, L10n.tr("收到无效的会话历史快照")) }
                    .also { next = it }
            }
            if (pending.historyPrefetch != null && pending.historyOperationId != null &&
                pendingCommandId !in next.sessionSyncCommands &&
                next.sessionReads[pending.historyOperationId]?.phase in setOf(SessionReadPhase.SUCCEEDED, SessionReadPhase.END_REACHED)) {
                updateState { latest -> latest.recordPrefetchResponse(pending.historyOperationId,
                    snapshot.entries.size, responseBytes, pending.attempts).also { next = it } }
                next.sessionReads[pending.historyOperationId]?.historyPrefetch?.copy(
                    beforeEntryId = snapshot.entries.firstOrNull()?.entryId ?: pending.beforeEntryId,
                    paused = snapshot.hasOlder != true || snapshot.entries.isEmpty())?.let { progress ->
                    synchronized(automaticHistoryLock) { automaticHistoryProgress[progress.scopeId] = progress }
                }
            }
            probe?.mark("snapshot_applied", "accepted=${pendingCommandId !in next.sessionSyncCommands} loading=${next.sessionHistory[runtimeId]?.loading} error=${next.conversations[runtimeId]?.chatSyncError != null}")
            flushToolRequests()
            // ADR-0037 §4：先落库再回执。Host 只有收到它才会把这次事务当作 committed。
            if (pendingCommandId !in next.sessionSyncCommands) {
                scope.launch(Dispatchers.IO) {
                    runCatching { relay.acknowledgeSessionSnapshot(runtimeId, snapshot.syncId) }
                }
            }
            val runtime = next.runtimes[runtimeId]
            if (pending.range == "preview" && pendingCommandId !in next.sessionSyncCommands &&
                next.appliedSessionState(runtimeId) != null) historyReconcileSchedule(runtimeId).confirmed(System.currentTimeMillis())
            if (runtime != null && pendingCommandId !in next.sessionSyncCommands && pending.range == "preview") {
                startAutomaticHistoryPrefetch(runtime)
            } else if (runtime != null && pending.historyPrefetch != null && pending.historyOperationId != null &&
                next.sessionReads[pending.historyOperationId]?.phase == SessionReadPhase.SUCCEEDED) {
                val progress = synchronized(automaticHistoryLock) { automaticHistoryProgress[pending.historyPrefetch.scopeId] }
                if (snapshot.hasOlder == true && progress != null) startAutomaticHistoryPrefetch(runtime, progress)
            } else if (pending.range == "history" && pending.historyPrefetch == null && pending.historyOperationId != null) {
                val continuedOp = next.sessionReads[pending.historyOperationId]?.takeIf {
                    it.kind == SessionReadKind.HISTORY && it.phase == SessionReadPhase.WAITING &&
                        next.ownsHistoryRead(it.operationId)
                }
                if (continuedOp != null) {
                    if (AppChatPreferences.showToolOutput) {
                        updateState { it.finishHistoryRead(continuedOp.operationId, SessionReadPhase.SUCCEEDED).also { s -> next = s } }
                    } else {
                        val paceMs = if (continuedOp.continuationPages >= HIDDEN_TOOL_FREE_PAGES) HIDDEN_TOOL_CONTINUATION_DELAY_MS else 0L
                        launchHistoryReadWorker(pairedDevice, continuedOp.historyKey, continuedOp, automatic = null, paceBeforeHopMs = paceMs)
                    }
                }
            }
            if (previous.sessions != next.sessions) {
                scheduleSessionCatalogSave()
            }
            val graphRuntimes = next.sessionSyncRequests.mapNotNull(next.runtimes::get)
            scheduleSessionGraphLoad(pairedDevice, graphRuntimes)
            if (next.connection == RelayConnection.ONLINE) reconnectDelayMs = 500
            notifyNewInteractions(previous, next, allowReplyCompletion = false)
        }
    }

    private fun scheduleSessionCatalogSave() {
        val pairedDevice = device
        scope.launch(Dispatchers.IO) {
            catalogWriteLock.withLock {
                if (device == pairedDevice) {
                    runCatching { saveSessionCatalog(pairedDevice) }
                        .onFailure { Log.e(RELOAD_TRACE_TAG, "session.catalog_save_failed", it) }
                }
            }
        }
    }

    private fun saveSessionCatalog(pairedDevice: DeviceCredential) {
        val current = mutableState.value
        val owner = current.hostId?.takeIf(String::isNotBlank) ?: return
        if (current.deviceId != pairedDevice.deviceId) return
        sessionCatalogStore.save(pairedDevice, owner, current.sessions.values)
    }

    private fun notifyNewInteractions(previous: RemoteState, next: RemoteState, allowReplyCompletion: Boolean = true) {
        notifier.syncLiveActivity(next.hostId ?: hostId, next.hostName ?: pairing.hostName, next)
        val effectiveBotMode = next.prefersBotHome(OrbisAppModeState.current)
        val snap = next.botSnapshot
        for (reply in replyCompletionObserver.observe(previous, next, generation, allowReplyCompletion)) {
            if (effectiveBotMode) {
                val isBotSession = !snap?.sessionId.isNullOrBlank() && reply.session == snap?.sessionId
                if (isBotSession) notifier.showReplyCompleted(reply.copy(runtimeName = snap?.name ?: "Orbis Bot"), openBot = true)
            } else {
                notifier.showReplyCompleted(reply)
            }
        }
        val previousIds = previous.conversations.values.flatMap { it.interactions.keys }.toSet()
        for ((runtimeId, conversation) in next.conversations) {
            val runtime = next.runtimes[runtimeId]
            if (effectiveBotMode && (runtime == null || !isBotMainRuntime(runtime, snap))) continue
            for (request in conversation.interactions.values) {
                if (request.requestId !in previousIds && isMobileSupportedInteractionKind(request.kind)) {
                    val label = if (effectiveBotMode) (snap?.name ?: "Orbis Bot") else (runtime?.let(next::runtimeDisplayName) ?: L10n.tr("Orbis 会话"))
                    notifier.show(label, request, openBot = effectiveBotMode)
                }
            }
        }
        if (effectiveBotMode && snap != null) {
            val prevNeedsKeys = previous.botSnapshot?.items.orEmpty()
                .filter { it.needsPersonalDecision(previous.botSnapshot?.allowApprovalDelegation == true) }
                .map { "${it.id}:${it.pendingAction?.requestId ?: it.pendingPrompt.orEmpty()}" }
                .toSet()
            for (item in snap.items) {
                if (!item.needsPersonalDecision(snap.allowApprovalDelegation)) continue
                val reqKey = item.pendingAction?.requestId ?: item.pendingPrompt.orEmpty()
                if ("${item.id}:$reqKey" !in prevNeedsKeys) {
                    val summary = item.pendingAction?.title?.takeIf(String::isNotBlank)
                        ?: item.pendingPrompt?.takeIf(String::isNotBlank)
                        ?: item.title
                    notifier.showBotNeedsYou(snap.name, item.id, reqKey.ifBlank { "prompt" }, summary)
                }
            }
        }
    }

    /** Loads the selected cached branch for offline display. */
    private suspend fun loadCachedSessionGraph(pairedDevice: DeviceCredential, sessionId: String) {
        val key = offlineHistoryKey(sessionId)
        var acceptance = SessionReadAcceptance()
        updateState { it.beginSessionRead(key, SessionReadKind.FIRST_PAGE,
            UUID.randomUUID().toString()).also { start -> acceptance = start.acceptance }.state }
        val operationId = acceptance.operationId ?: return
        if (acceptance.merged) return
        registerReadWorker(operationId, currentCoroutineContext()[Job]!!)
        try {
            currentCoroutineContext().ensureActive()
            val cacheId = sessionId.takeIf(::isCodexCatalogId)
            if (prepareSessionCache(pairedDevice, sessionId, mutableState.value.sessions[sessionId]?.agentKind, cacheId)) return
            val storage = cacheId ?: sessionId
            val graph = synchronized(sessionGraphStore) {
                val leafId = sessionGraphStore.latestLeaf(pairedDevice, storage)
                val range = sessionGraphStore.readBranch(pairedDevice, storage, leafId, maxEntries = previewPageSize)
                if (leafId == null || range.entries.isEmpty()) null else
                    sessionGraphStore.withCacheVersions(pairedDevice, SessionGraph(sessionId,
                        range.entries.associateBy(SessionGraphEntry::entryId), SessionBranchCursor(leafId),
                        sessionGraphStore.readTurnTimings(pairedDevice, storage).associateBy(TurnTiming::turnId)))
            }
            currentCoroutineContext().ensureActive()
            updateState { if (device != pairedDevice) it else if (graph == null)
                it.finishHistoryRead(operationId, SessionReadPhase.FAILED, L10n.tr("本地首屏存在缺口，请连接后重试"))
                else it.applyFirstSessionPage(operationId, graph) }
        } catch (error: CancellationException) {
            updateState { it.finishHistoryRead(operationId, SessionReadPhase.CANCELLED) }
            throw error
        } catch (error: Exception) {
            failLocalSessionRead(operationId, error)
        } finally {
            updateState { state -> if (state.sessionReads[operationId]?.phase?.active == true)
                state.finishHistoryRead(operationId, SessionReadPhase.CANCELLED) else state }
        }
    }

    private data class PersistedSessionSnapshotResult(
        val entries: List<SessionGraphEntry>,
        /** 盘上那份条目对应的显示投影，与 entries 同源；线上没给显示结果时为 null。 */
        val display: DisplayBatch? = null,
        val foldedSpans: List<SessionFoldedProcessSpan> = emptyList(),
        val stale: Boolean = false,
    )

    private fun forgetEvictedHistory() {
        val evicted = sessionGraphStore.takeEvictions(device)
        if (evicted.isNotEmpty()) updateState { it.withoutCachedHistory(evicted) }
    }

    private fun persistSessionSnapshot(
        pairedDevice: DeviceCredential,
        connectionGeneration: Int,
        runtimeId: String,
        commandId: String,
        snapshot: SessionGraphSnapshot,
    ): PersistedSessionSnapshotResult {
        val runtime = mutableState.value.runtimes[runtimeId]
        prepareSessionCache(pairedDevice, snapshot.sessionId, runtime?.agentKind, runtime?.codexCatalogId)
        val committed = ingestSessionSnapshot(
            sessionGraphStore, pairedDevice, runtimeId, commandId, snapshot,
            currentState = { mutableState.value },
            connectionCurrent = { connectionGeneration == generation && device == pairedDevice && shouldConnect &&
                mutableState.value.sessionSyncCommands[commandId]?.connectionGeneration == connectionGeneration },
        )
        forgetEvictedHistory()
        return PersistedSessionSnapshotResult(
            committed?.entries.orEmpty(), committed?.display, committed?.foldedSpans.orEmpty(), stale = committed == null,
        )
    }

    private suspend fun handleSessionProcessPagePayload(payload: String, connectionGeneration: Int) {
        val decoded = runCatching {
            val outer = messageJson.parseToJsonElement(payload).jsonObject
            val event = outer["event"]?.jsonObject ?: error("session_event_missing")
            val page = messageJson.decodeFromJsonElement<SessionProcessPage>(event)
            val runtimeId = outer["runtimeId"]?.jsonPrimitive?.contentOrNull ?: error("runtime_id_missing")
            val sequence = outer["sequence"]?.jsonPrimitive?.longOrNull ?: error("sequence_missing")
            Triple(runtimeId, page, sequence)
        }.getOrNull() ?: return
        val (runtimeId, page, sequence) = decoded
        val pending = pendingProcessExpands.remove(page.requestId)
        val pairedDevice = device ?: return
        relayStateLock.withLock {
            if (connectionGeneration != generation || device != pairedDevice || !shouldConnect) return@withLock
            val seqKey = "$runtimeId\u0000msg"
            if (pending == null || pending.runtimeId != runtimeId || pending.sessionId != page.sessionId ||
                pending.anchorEntryId != page.anchorEntryId) {
                updateState { state ->
                    state.copy(lastSequence = state.lastSequence + (seqKey to maxOf(state.lastSequence[seqKey] ?: -1L, sequence)))
                }
                return@withLock
            }
            if (!page.error.isNullOrBlank()) {
                updateState { state ->
                    val conv = state.conversations[runtimeId]
                    state.copy(
                        conversations = if (conv == null) state.conversations else state.conversations + (
                            runtimeId to conv.copy(
                                expandingProcessAnchors = conv.expandingProcessAnchors - page.anchorEntryId,
                                processExpandErrors = conv.processExpandErrors + (page.anchorEntryId to page.error),
                                revision = conv.revision + 1,
                            )
                        ),
                        lastSequence = state.lastSequence + (seqKey to maxOf(state.lastSequence[seqKey] ?: -1L, sequence)),
                    )
                }
                return@withLock
            }
            val runtime = mutableState.value.runtimes[runtimeId]
            val storage = runtime?.codexCatalogId ?: page.sessionId
            val persisted = runCatching {
                prepareSessionCache(pairedDevice, page.sessionId, runtime?.agentKind, runtime?.codexCatalogId)
                synchronized(sessionGraphStore) {
                    val cleared = if (page.remainingSpan?.anchorEntryId == page.anchorEntryId) emptyList()
                    else listOf(page.anchorEntryId)
                    sessionGraphStore.upsert(
                        device = pairedDevice,
                        sessionId = storage,
                        entries = page.entries,
                        turnTimings = page.turnTimings,
                        agentKind = runtime?.agentKind,
                        source = page.source,
                        activateSource = false,
                        display = page.display,
                        foldedSpans = listOfNotNull(page.remainingSpan),
                        clearedFoldedAnchors = cleared,
                    )
                    val entries = sessionGraphStore.readEntries(pairedDevice, storage, page.entries.map(SessionGraphEntry::entryId))
                    val committedDisplay = page.display?.let { wire ->
                        val stored = sessionGraphStore.readCommittedDisplay(pairedDevice, storage, entries.map(SessionGraphEntry::entryId))
                        DisplayBatch(
                            projectionVersion = wire.projectionVersion,
                            entries = entries.mapNotNull { stored.entries[it.entryId] },
                            windowStart = stored.windowStart ?: wire.windowStart,
                        )
                    }
                    entries to committedDisplay
                }
            }
            forgetEvictedHistory()
            val committed = persisted.getOrNull()
            if (committed == null) {
                val err = persisted.exceptionOrNull()?.message ?: L10n.tr("步骤缓存写入失败")
                updateState { state ->
                    val conv = state.conversations[runtimeId]
                    state.copy(
                        conversations = if (conv == null) state.conversations else state.conversations + (
                            runtimeId to conv.copy(
                                expandingProcessAnchors = conv.expandingProcessAnchors - page.anchorEntryId,
                                processExpandErrors = conv.processExpandErrors + (page.anchorEntryId to err),
                                revision = conv.revision + 1,
                            )
                        ),
                        lastSequence = state.lastSequence + (seqKey to maxOf(state.lastSequence[seqKey] ?: -1L, sequence)),
                    )
                }
                return@withLock
            }
            updateState { state ->
                state.applyExpandedProcessPage(
                    runtimeId = runtimeId,
                    sessionId = page.sessionId,
                    anchorEntryId = page.anchorEntryId,
                    committedEntries = committed.first,
                    committedDisplay = committed.second,
                    turnTimings = page.turnTimings,
                    remainingSpan = page.remainingSpan,
                    sequenceKey = seqKey,
                    sequence = sequence,
                )
            }
        }
    }
    /** 本地是否有这个会话的任何痕迹：没有叶也没有缓存代次 → 全新会话。 */
    private fun hasAnyLocalSessionData(pairedDevice: DeviceCredential, sessionId: String?): Boolean {
        if (sessionId == null) return false
        return synchronized(sessionGraphStore) {
            sessionGraphStore.latestLeaf(pairedDevice, sessionId) != null ||
                sessionGraphStore.cacheEpoch(pairedDevice, sessionId) != null
        }
    }

    private fun loadLocalGraphForRuntime(
        pairedDevice: DeviceCredential,
        runtime: RuntimeSummary,
    ): SessionGraph? {
        val sessionId = runtime.sessionId ?: return null
        val storage = runtime.codexCatalogId ?: sessionId
        prepareSessionCache(pairedDevice, sessionId, runtime.agentKind, runtime.codexCatalogId)
        return synchronized(sessionGraphStore) {
            val observedLeaf = sessionGraphStore.latestLeaf(pairedDevice, storage)
            var graph = SessionGraph(sessionId, cacheEpoch = sessionGraphStore.cacheEpoch(pairedDevice, storage))
            for (leaf in listOfNotNull(runtime.sessionLeafId, observedLeaf).distinct()) {
                val range = sessionGraphStore.readBranch(pairedDevice, storage, leaf, maxEntries = previewPageSize)
                graph = graph.merge(SessionGraphSnapshot(sessionId, "local", SessionBranchCursor(leaf), "prepend", range.entries,
                    foldedSpans = range.foldedSpans.values.toList()))
            }
            graph = graph.merge(SessionGraphSnapshot(sessionId, "local", SessionBranchCursor(), "prepend", emptyList(),
                turnTimings = sessionGraphStore.readTurnTimings(pairedDevice, storage)))
            graph = sessionGraphStore.withCacheVersions(pairedDevice, graph.copy(sessionId = storage)).copy(sessionId = sessionId)
            graph.takeIf { it.entries.isNotEmpty() || it.cacheEpoch != null && runtime.sessionLeafId == null }?.let {
                if (it.cursor.leafId == null) it.copy(cursor = SessionBranchCursor(observedLeaf)) else it
            }
        }
    }
    private fun scheduleSessionGraphLoad(pairedDevice: DeviceCredential, runtimes: List<RuntimeSummary>) {
        val requests = runtimes.map { SessionLoadRequest(pairedDevice, it) }
        launchSessionLoads(requests)
    }

    private fun launchSessionLoads(requests: List<SessionLoadRequest>) {
        val worker = sessionLoads.enqueue(requests) ?: return
        scope.launch(Dispatchers.IO) {
            try {
                while (true) {
                    val batch = sessionLoads.take(worker, mutableState.value.selectedRuntimeId) ?: break
                    for (request in batch) {
                        if (request.device != device) continue
                        try {
                            loadSessionGraphsFor(request.device, listOf(request.runtime))
                        } catch (error: CancellationException) {
                            throw error
                        } catch (error: Exception) {
                            reportSessionLoadFailure(request.runtime.runtimeId, error)
                        }
                    }
                }
            } finally {
                val pending = sessionLoads.release(worker)
                if (pending.isNotEmpty() && shouldConnect) launchSessionLoads(pending)
            }
        }
    }

    /** Runs before any old canonical content can be seeded or validated in memory. */
    private fun prepareSessionCache(pairedDevice: DeviceCredential, sessionId: String, agentKind: String?, cacheId: String? = null): Boolean {
        // 显示投影版本换代与 Codex 格式重建一样，都要先清掉该目录身份的缓存再让内容重新进来。
        val storage = cacheId ?: sessionId
        val codexRebuilt = sessionGraphStore.prepareSession(pairedDevice, storage, agentKind)
        val displayRebuilt = sessionGraphStore.prepareDisplayCache(pairedDevice, storage, expectedMessageDisplayVersion.takeIf { mutableState.value.e2eReady })
        if (codexRebuilt || displayRebuilt) {
            // 这条日志是"一直在重新同步"的判据：重复出现说明重建判据没有收敛。
            Log.i(RELOAD_TRACE_TAG, "session.cache_rebuild sessionId=$sessionId codex=$codexRebuilt display=$displayRebuilt")
        }
        if (device != pairedDevice || !(codexRebuilt || displayRebuilt)) return false
        val current = mutableState.value
        val affected = current.historyReads.values.filter { it.sessionId == sessionId && it.phase.active }.map { it.operationId }
        updateState { state -> if (device != pairedDevice) state else state.afterSessionCacheRebuild(sessionId, storage).reconcileHistoryReads() }
        synchronized(historyJobs) { affected.mapNotNull { historyJobs[it] } }.forEach(Job::cancel)
        scheduleSessionGraphLoad(pairedDevice, mutableState.value.runtimes.values.filter { it.sessionId == sessionId && it.sessionGraphSync })
        return true
    }

    /**
     * Publishes a state transform without losing a concurrent writer's update.
     *
     * The relay frame loop mutates `mutableState` while the background session loader reads a state
     * snapshot, spends seconds decrypting the local tree, and writes its result back. Because that
     * read-modify-write window is seconds wide, a plain assignment silently reverted every frame
     * that landed inside it: the runtime kept reading as `running` after Pi had settled, the cached
     * `sessionLeafId` froze so every catch-up round was rejected as stale (leaving the chat behind a
     * permanent "Session 已产生更新" banner and re-requesting the same preview forever), and streamed
     * output never reached the chat. Callers now evaluate their transform against the state they
     * actually replace. The short writer lock covers pure state transforms only; cache IO remains
     * outside it and submits identity-bearing results for a fresh ownership check.
     */
    private fun updateState(transform: (RemoteState) -> RemoteState) {
        var ledgerRead: String? = null
        var settlementSyncs: Set<String> = emptySet()
        var recheck = false
        var capturedName = false
        var retiredViewer: FileChangeViewer? = null
        var launchDraftMoves: List<Pair<RuntimeSummary, RuntimeSummary>> = emptyList()
        synchronized(stateWriterLock) {
            val current = mutableState.value
            var next = transform(current).openAcknowledgedSession().trackSessionReadDemands(current).reconcileHistoryReads(current)
            if (current.supportsHostBot && (!next.e2eReady || !next.supportsHostBot)) botRequests.cancelInitialRead()
            if (!next.e2eReady && next.pendingWorkbenchCloses.isNotEmpty()) {
                next = next.copy(pendingWorkbenchCloses = emptyMap()).workbenchCloseFailed(next.pendingWorkbenchCloses.keys.first())
            }
            if (!next.feedback.foreground && next.sessionActivation != null) next = next.copy(sessionActivation = null)
            val named = next.reconcileSessionTitleCache(current)
            capturedName = named !== next
            next = named
            if ((!next.e2eReady || next.connection != RelayConnection.ONLINE) &&
                (next.agentProviders.requestId != null || next.agentProviders.pendingRemovals.isNotEmpty())) {
                next = next.copy(agentProviders = next.agentProviders.stopOperation(L10n.tr("连接已断开，请刷新以确认操作结果")))
            }
            if (!next.e2eReady || next.connection != RelayConnection.ONLINE) {
                next = next.settleProviderDomainRead()
            }
            if ((!next.e2eReady || next.connection != RelayConnection.ONLINE) && next.agentProviders.quotaRequestId != null) {
                next = next.interruptSubscriptionQuery()
            }
            val handoffs = next.launchDraftMoves
            for ((from, to) in handoffs) {
                val launchId = from.runtimeId.removePrefix("launch:")
                val record = configuredLaunchJournal.snapshot(launchId) ?: continue
                if (record["sessionId"]?.jsonPrimitive?.contentOrNull != to.sessionId) continue
                val firstId = record["firstMessageId"]?.jsonPrimitive?.contentOrNull
                configuredLaunchJournal.handoff(launchId, ConfiguredFirstMessage.landed(record, to,
                    next.pendingSends[firstId]?.createdAt ?: System.currentTimeMillis()))
            }
            launchDraftMoves = handoffs
            if (handoffs.isNotEmpty()) next = next.copy(launchDraftMoves = emptyList())
            val firstMessages = configuredLaunchJournal.firstMessages
            val (restored, materialized) = next.reconcileConfiguredFirstMessages(firstMessages)
            configuredLaunchJournal.forgetFirstMessages(materialized)
            val retained = firstMessages.mapTo(mutableSetOf()) { it.messageId }
            configuredLaunchJournal.pending.mapNotNullTo(retained) { it["firstMessageId"]?.jsonPrimitive?.contentOrNull }
            val (reconciled, syncs) = restored.reconcilePendingSends(System.currentTimeMillis(), retained::contains)
            next = reconciled
            val configuration = next.sessionConfiguration.reconcileLaunchJournal(configuredLaunchJournal.isLoaded)
            if (configuration !== next.sessionConfiguration) next = next.copy(sessionConfiguration = configuration)
            settlementSyncs = syncs
            recheck = next.pendingSends.values.any { it.state == PendingSendState.Accepted && !it.sawBusy }
            if (current.changeViewer != null && next.changeViewer == null) retiredViewer = current.changeViewer
            if (current.connection != next.connection) changeWindow.value = null
            // ADR-0049 §7 L5：结果不明的操作发起一次核对读取（只在加密通道可用时）；读取序号先登记，再发出。
            if (next.ledgerVerifyWanted && next.ledgerConnectionOpen && next.e2eReady) {
                val requestId = OperationKinds.VERIFY_REQUEST_PREFIX + UUID.randomUUID()
                next = next.beginLedgerRead(requestId)
                ledgerRead = requestId
            }
            next = next.withTransferFailureFeedback(current, transferFeedbackScope)
            if (next.selectedRuntimeId != current.selectedRuntimeId || next.selectedOfflineSessionId != current.selectedOfflineSessionId ||
                next.runtimes !== current.runtimes) {
                val selected = next.selectedRuntimeId?.let { next.runtimes[it] }
                val opened = next.selectedOfflineSessionId ?: selected?.directorySessionId
                if (sessionGraphStore.setOpened(device, opened) && opened != null) {
                    scope.launch(Dispatchers.IO) { sessionGraphStore.touch(device, opened) }
                }
            }
            if (next !== current) mutableState.value = next
        }
        ledgerRead?.let(::sendLedgerVerify)
        // ADR-0049 §6.8 / V17：启动成功后，启动页的草稿迁到真实会话。
        launchDraftMoves.forEach { (from, to) ->
            device?.let { paired ->
                val text = draftStore.load(paired, from)
                if (draftIdentity(paired, from) != draftIdentity(paired, to) && text.isNotBlank() && draftStore.load(paired, to).isBlank()) {
                    draftStore.save(paired, to, text)
                    draftStore.save(paired, from, "")
                }
            }
        }
        if (mutableState.value.configSelections.isNotEmpty() && !resubmittingConfig) {
            resubmittingConfig = true
            try { resubmitConfigSelections() } finally { resubmittingConfig = false }
        }
        if (mutableState.value.readySends().isNotEmpty()) flushReadySends()
        // Local graph hydration also learns names; it need not receive another remote event
        // to persist them. Disk IO stays outside the state writer lock and the UI thread.
        if (capturedName) scheduleSessionCatalogSave()
        retiredViewer?.let { relay.sendToolCommand(it.runtimeId, it.cancelCommand()) }
        if (settlementSyncs.isNotEmpty()) scope.launch { settlementSyncs.forEach { refreshRuntime(it) } }
        if (recheck && pendingSendCheckJob?.isActive != true) {
            pendingSendCheckJob = scope.launch {
                delay(PENDING_SEND_ACCEPTED_IDLE_GRACE_MS + 500)
                updateState { it }
            }
        }
    }

    /**
     * 入站队列的溢出收尾（ADR-0040 §4/§5）。
     *
     * - 会话面丢弃：对可见会话补一次源端同步，限频 3 秒。丢帧不是失败，不写任何错误字段；
     *   但安静会话没有新事件来要同步，不补就会永久停在旧快照（ADR-0037 §5）。
     * - 控制面丢弃：同一动作。`session.sync` 响应里带 `interaction.snapshot` 与会话状态，
     *   重同步能重建控制面丢掉的可见事实；**不再断开连接**——2026-10-23 真机实测，
     *   一次消费停顿把 ctl 预算顶爆后断链，重连又要从头同步，形成反复掉线的循环。
     */
    private fun handleInboundOverflow(overflow: InboundFrameLanes.Overflow, connectionGeneration: Int) {
        if (overflow.controlFrames > 0) {
            Log.w(RELOAD_TRACE_TAG, "inbound.overflow lane=ctl dropped=${overflow.controlFrames}")
        }
        if (!overflow.any) return
        Log.i(RELOAD_TRACE_TAG, "inbound.overflow lane=msg dropped=${overflow.sessionFrames}")
        if (connectionGeneration != generation || !shouldConnect) return
        val now = System.currentTimeMillis()
        if (now - lastInboundRecoveryAt < INBOUND_RECOVERY_INTERVAL_MS) return
        val current = mutableState.value
        if (current.connection != RelayConnection.ONLINE) return
        val runtime = current.selectedRuntimeId?.let(current.runtimes::get) ?: return
        val pairedDevice = device ?: return
        lastInboundRecoveryAt = now
        updateState { it.copy(sessionSyncRequests = it.sessionSyncRequests + runtime.runtimeId) }
        scheduleSessionGraphLoad(pairedDevice, listOf(runtime))
    }

    /** Atomic registration/ticks precede sends; every effect rechecks its immutable task. */
    /** 背压复活的最小间隔：比消息速率慢得多，链路上只多出可忽略的空请求。 */
    private var syncBusyReviveAt = 0L
    /** 入站丢帧后补同步的限频（ADR-0040 §4）；只由 relay 消费协程读写。 */
    private var lastInboundRecoveryAt = 0L

    private fun runSessionSyncScheduler() {
        val pairedDevice = device ?: return
        val connectionGeneration = generation
        val state = mutableState.value
        if (!shouldConnect || state.connection != RelayConnection.ONLINE || !state.e2eReady) return
        var tick = SessionSyncTick(state, emptyList())
        updateState { current ->
            advanceSessionSyncTasks(current, System.currentTimeMillis(), connectionGeneration).also { tick = it }.state
        }
        for ((commandId, pending) in tick.send) {
            if (device != pairedDevice || pending.connectionGeneration != generation ||
                mutableState.value.sessionSyncCommands[commandId] != pending) continue
            val sent = runCatching { relay.syncSession(
                runtimeId = pending.runtimeId, sessionId = pending.sessionId, syncId = pending.syncId,
                knownLeafId = pending.knownLeafId, targetLeafId = pending.requestTargetLeafId,
                beforeEntryId = pending.beforeEntryId,
                maxEntries = pending.historyPrefetch?.nextMaxEntries ?: if (pending.range == "history") historyPageSize else previewPageSize,
                range = pending.range, commandId = commandId,
                knownState = pending.knownState,
                historyPrefetch = pending.historyPrefetch,
                processFold = "fold".takeIf { processFoldSupported && pending.range in setOf("preview", "history") },
            ) }.getOrNull()
            // A temporary lack of path consumes an attempt; the bounded policy owns retry timing.
            Log.i(RELOAD_TRACE_TAG, "session.sync.send syncId=${pending.syncId} range=${pending.range} attempt=${pending.attempts} sent=${sent != null}")
        }
        if (tick.recoverRuntimeIds.isNotEmpty() && device == pairedDevice && generation == connectionGeneration) {
            val current = mutableState.value
            if (shouldConnect && current.connection == RelayConnection.ONLINE && current.e2eReady) {
                val recover = tick.recoverRuntimeIds.mapNotNull { id -> current.runtimes[id]?.takeIf {
                    id == current.selectedRuntimeId && it.sessionId == tick.state.runtimes[id]?.sessionId
                } }
                scheduleSessionGraphLoad(pairedDevice, recover)
            }
        }
        // 背压用掉重试额度后会撤掉需求（否则每条消息都会再要一次，变成重试风暴）。
        // 撤掉之后就没有人再要了：会话一安静，画面就会停在旧快照上。这里低频复活，
        // 5 秒一次，直到某次同步成功把 streak 清零。
        val now = System.currentTimeMillis()
        if (now >= syncBusyReviveAt) {
            val stalled = state.runtimes.values.filter { runtime ->
                runtime.sessionGraphSync &&
                    (state.sessionSyncBusyStreaks[runtime.runtimeId] ?: 0) >= MAX_SYNC_BUSY_RETRIES
            }
            if (stalled.isNotEmpty()) {
                syncBusyReviveAt = now + SYNC_BUSY_REVIVE_MS
                scheduleSessionGraphLoad(pairedDevice, stalled)
            }
        }
    }
    private suspend fun loadSessionGraphsFor(pairedDevice: DeviceCredential, runtimes: List<RuntimeSummary>) {
        val connectionGeneration = generation
        for (requested in runtimes.sortedBy { it.runtimeId != mutableState.value.selectedRuntimeId }) {
            if (device != pairedDevice || !shouldConnect || generation != connectionGeneration ||
                mutableState.value.connection != RelayConnection.ONLINE) return
            val runtime = mutableState.value.runtimes[requested.runtimeId]?.takeIf { it.sessionId == requested.sessionId && it.codexCatalogId == requested.codexCatalogId }
                ?: continue
            val sessionId = runtime.sessionId ?: continue
            if (runtime.runtimeId != mutableState.value.selectedRuntimeId) {
                continue
            }
            prepareSessionCache(pairedDevice, sessionId, runtime.agentKind, runtime.codexCatalogId)
            val initial = mutableState.value
            // A trusted baseline needs a source check, not another local decrypt/projection pass.
            val conditional = initial.requestedSessionRecovery(runtime.runtimeId, generation, UUID.randomUUID().toString())
                ?.takeIf { it.knownState != null }
            if (conditional != null) {
                sendSessionSync(pairedDevice, newSessionSyncCommandId(), conditional)
                continue
            }
            if (initial.conversations[runtime.runtimeId]?.hasLiveSnapshot != true ||
                initial.runtimeSessionViews[runtime.runtimeId]?.leafId != runtime.sessionLeafId) {
                var acceptance = SessionReadAcceptance()
                updateState { it.beginSessionRead(runtime.runtimeId, SessionReadKind.FIRST_PAGE,
                    UUID.randomUUID().toString()).also { start -> acceptance = start.acceptance }.state }
                val operationId = acceptance.operationId
                if (operationId != null && !acceptance.merged) launchFirstSessionPage(pairedDevice, runtime, operationId)
            }
            // Display completion and source confirmation are independent facts. A local failure
            // neither consumes recovery demand nor prevents an independently owned source check.
            relayStateLock.withLock {
                val current = mutableState.value
                if (device != pairedDevice || generation != connectionGeneration ||
                    current.selectedRuntimeId != runtime.runtimeId || current.runtimes[runtime.runtimeId]?.sessionId != sessionId ||
                    current.syncPreviewBlocked(runtime.runtimeId, runtime.sessionLeafId)) return@withLock
                if (current.sessionSyncCommands.values.any { it.runtimeId == runtime.runtimeId }) return@withLock
                val recovery = current.requestedSessionRecovery(runtime.runtimeId, generation, UUID.randomUUID().toString())
                if (recovery != null) sendSessionSync(pairedDevice, newSessionSyncCommandId(), recovery)
            }
        }
    }
    /**
     * 处理上传的入站消息。
     *
     * `requestId` 就是发起时的 `taskId`，所以 `ready`/`failed` 能直接定位任务；
     * `progress`/`finished` 用 `uploadId` 反查。
     */
    /**
     * Host 迟迟不来拉（read）的上传：重新 advertise 一次。
     *
     * 接收方驱动（ADR-0012）之后手机没有上传调度器——数据是 Host 来拉的。任务挂在
     * uploading 却 10 秒没有任何 read，只可能是 Host 的内存里已经没有这个句柄
     * （重启 / 空闲回收）。init 是幂等的续传入口：Host 命中同一份 `.part`，回 ready
     * 带上续传偏移，传输原地接上。限频由 uploadLastAdvertiseAt 把关。
     */
    private fun reAdvertiseStalledUploads() {
        val now = System.currentTimeMillis()
        val tasks = mutableState.value.uploads.values
            .filter { it.status == "uploading" && it.uploadId != null }
        for (task in tasks) {
            val uploadId = task.uploadId ?: continue
            val lastRead = uploadLastReadAt[uploadId] ?: 0L
            val lastAdvertised = uploadLastAdvertiseAt[task.taskId] ?: 0L
            if (now - maxOf(lastRead, lastAdvertised) < UPLOAD_READ_IDLE_MS) continue
            Log.i(RELOAD_TRACE_TAG, "upload.re_advertise taskId=${task.taskId} name=${task.displayName} durable=${task.durableBytes}")
            uploadLastAdvertiseAt[task.taskId] = now
            relay.initUpload(
                requestId = task.taskId,
                runtimeId = task.runtimeId,
                directory = task.directory,
                fileName = task.displayName,
                size = task.size,
                sha256 = task.sha256,
                mimeType = task.mimeType,
            )
        }
    }

    private fun processUploadPayload(payload: String) {
        val message = messageJson.parseToJsonElement(payload).jsonObject
        val messageType = message["type"]?.jsonPrimitive?.contentOrNull ?: return
        if (!messageType.startsWith("file.upload.")) return
        val uploadId = message["uploadId"]?.jsonPrimitive?.contentOrNull
        val taskId = message["requestId"]?.jsonPrimitive?.contentOrNull
        val task = mutableState.value.uploads.values.firstOrNull { candidate ->
            (uploadId != null && candidate.uploadId == uploadId) || (taskId != null && candidate.taskId == taskId)
        } ?: run {
            // 用户可能在 init 与 ready 之间删除任务；拿到迟到的身份后仍要通知 Host 取消。
            if (messageType == "file.upload.ready" && uploadId != null) relay.cancelUpload(uploadId)
            return
        }
        when (messageType) {
            // 接收方驱动（ADR-0012）：Host 按它的持久前缀要一块，手机读源文件应答。
            // 读失败就不回话——Host 的拉取循环超时后会重发同一个 read，天然自愈。
            "file.upload.read" -> {
                val assigned = uploadId ?: return
                val offset = message["offset"]?.jsonPrimitive?.longOrNull ?: return
                val length = message["length"]?.jsonPrimitive?.intOrNull ?: return
                if (length <= 0) return
                uploadLastReadAt[assigned] = System.currentTimeMillis()
                scope.launch(Dispatchers.IO) {
                    val data = runCatching { artifactUploadStore.read(task.taskId, offset, length) }
                        .getOrElse { error ->
                            Log.e(RELOAD_TRACE_TAG, "upload.read_failed taskId=${task.taskId} offset=$offset: ${error.message}")
                            return@launch
                        }
                    Log.i(RELOAD_TRACE_TAG, "upload.read_served uploadId=$assigned offset=$offset bytes=${data.size}")
                    relay.sendUploadChunk(task.runtimeId, assigned, offset, data)
                }
            }
            "file.upload.ready" -> {
                val assigned = uploadId ?: return
                val received = message["receivedBytes"]?.jsonPrimitive?.longOrNull ?: 0
                artifactUploadStore.bindUpload(task.taskId, assigned, received)
                // ready 之后 Host 的第一个 read 应该在 200ms 内到达：从这里起算空闲时钟。
                uploadLastReadAt[assigned] = System.currentTimeMillis()
                publishUpload(task.taskId) { it.copy(uploadId = assigned, status = "uploading", durableBytes = received, sentBytes = received, error = null) }
            }
            "file.upload.progress" -> {
                val received = message["receivedBytes"]?.jsonPrimitive?.longOrNull ?: return
                // 只动内存里的权威进度；落盘留给状态转换，避免每片写一次 JSON。
                artifactUploadStore.noteProgress(task.taskId, received)
                publishUpload(task.taskId) { it.copy(durableBytes = maxOf(it.durableBytes, received)) }
            }
            "file.upload.finished" -> {
                val path = message["path"]?.jsonPrimitive?.contentOrNull ?: return
                artifactUploadStore.complete(task.taskId, path)
                synchronized(uploadLock) {
                    uploadId?.let { uploadLastReadAt.remove(it) }
                }
                uploadLastAdvertiseAt.remove(task.taskId)
                publishUpload(task.taskId) { it.copy(status = "completed", remotePath = path, durableBytes = it.size, sentBytes = it.size, error = null) }
            }
            "file.upload.failed" -> {
                val code = message["code"]?.jsonPrimitive?.contentOrNull
                // 完成是终态：迟到的失败不能把一次成功的上传翻转成失败。
                if (task.status == "completed") return
                // Host 不认识这个 uploadId（Host 重启 / 同文件新 init 顶掉 / 空闲回收）。
                // 任务自带重新发起的全部材料（目录/文件名/大小/sha256），重新 advertise 一次：
                // Host 命中同一份 `.part` 回 ready 带续传偏移，传输原地接上。
                if (code == "unknown_transfer") {
                    Log.i(RELOAD_TRACE_TAG, "upload.unknown_transfer re-advertise taskId=${task.taskId} name=${task.displayName}")
                    uploadLastAdvertiseAt[task.taskId] = System.currentTimeMillis()
                    relay.initUpload(
                        requestId = task.taskId,
                        runtimeId = task.runtimeId,
                        directory = task.directory,
                        fileName = task.displayName,
                        size = task.size,
                        sha256 = task.sha256,
                        mimeType = task.mimeType,
                    )
                    return
                }
                val text = message["message"]?.jsonPrimitive?.contentOrNull ?: L10n.tr("发送失败")
                artifactUploadStore.fail(task.taskId, text)
                synchronized(uploadLock) {
                    uploadId?.let { uploadLastReadAt.remove(it) }
                }
                publishUpload(task.taskId) { it.copy(status = "failed", error = text) }
            }
        }
    }

    private fun publishUpload(taskId: String, transform: (UploadTask) -> UploadTask) {
        updateState { current ->
            val task = current.uploads[taskId] ?: return@updateState current
            val next = transform(task)
            val updated = current.copy(uploads = current.uploads + (taskId to next))
            // ADR-0049 §6.2：上传结束时，等待它的消息写入或转失败。
            if (next.status == task.status || next.status !in setOf("completed", "failed", "cancelled")) updated
            else updated.ledgerUploadSettled(taskId, next.status == "completed" && next.remotePath != null,
                L10n.tr("附件上传失败：{0}", next.displayName) + (next.error?.let { L10n.tr("（{0}）", it) } ?: if (next.status == "cancelled") L10n.tr("（上传已取消）") else ""))
        }
        flushReadySends()
    }

    private fun processArtifactPayload(payload: String) {
        val message = messageJson.parseToJsonElement(payload).jsonObject
        val messageType = message["type"]?.jsonPrimitive?.contentOrNull
        if (messageType != "runtime.event") return
        val runtimeId = message["runtimeId"]?.jsonPrimitive?.contentOrNull ?: error(L10n.tr("会话 ID 无效"))
        val event = message["event"]?.jsonObject ?: return
        when (event["type"]?.jsonPrimitive?.contentOrNull) {
            "artifact.started" -> {
                val commandId = event["commandId"]?.jsonPrimitive?.contentOrNull ?: error(L10n.tr("下载命令 ID 无效"))
                val transferId = event["transferId"]?.jsonPrimitive?.contentOrNull ?: error(L10n.tr("下载传输标识无效"))
                val currentState = mutableState.value
                if (commandId.isWorkspaceShareCommand() && commandId !in currentState.pendingDownloads) {
                    if (currentState.downloads[commandId]?.transferId != transferId) relay.cancelArtifact(hostId, transferId)
                    return
                }
                val artifact = event["artifact"]?.let {
                    messageJson.decodeFromJsonElement<RemoteArtifact>(it)
                } ?: error(L10n.tr("下载项元数据无效"))
                if (commandId.isWorkspaceShareCommand() && artifact.size > WORKSPACE_SHARE_MAX_BYTES) {
                    relay.cancelArtifact(hostId, transferId)
                    return
                }
                val currentTask = currentState.downloads.values.firstOrNull {
                    !it.isWorkspaceShare && it.runtimeId == runtimeId &&
                        (it.sourceArtifactId == artifact.artifactId ||
                            it.sourcePath != null && it.sourcePath == artifact.path)
                }
                val isPendingDownload = commandId in currentState.pendingDownloads
                if (!isPendingDownload && currentTask?.status in setOf("failed", "cancelled")) return
                if (!isPendingDownload && currentTask?.transferId != null && currentTask.transferId != transferId) return
                if (!isPendingDownload && currentTask?.commandId != null && currentTask.commandId != commandId) return
                artifactDownloadStore.start(
                    runtimeId,
                    commandId,
                    transferId,
                    event["offset"]?.jsonPrimitive?.longOrNull
                        ?: mutableState.value.pendingDownloads[commandId]?.offset
                        ?: 0,
                    artifact,
                    hostId = hostId,
                )
            }
            "artifact.failed" -> {
                val artifactId = event["artifactId"]?.jsonPrimitive?.contentOrNull
                event["transferId"]?.jsonPrimitive?.contentOrNull?.let { transferId ->
                    if (artifactId != null) {
                        artifactDownloadStore.fail(runtimeId, transferId, artifactId, event["error"]?.jsonPrimitive?.contentOrNull)
                    }
                }
            }
        }
    }

    private fun processArtifactChunk(payload: ByteArray) {
        val frame = decodeArtifactChunkFrame(payload)
        if (isRemoteDesktopTransferId(frame.transferId)) {
            remoteDesktop.consumeBinaryFrame(frame)
            return
        }
        if (browserPreview.consume(frame)) return
        val state = mutableState.value
        val task = state.downloads.values.firstOrNull {
            // The frame runtimeId is the Host serving the download. The task runtimeId is
            // the source session that produced the file, so transferId is the shared identity.
            it.transferId == frame.transferId
        } ?: return
        // 不再要求 status 恰好是 "downloading"：传输的身份由 (runtimeId, transferId) 唯一确定，
        // 而 store 里那条流才是「这次传输是否还活着」的权威。以前这里一旦状态被别的路径短暂改成
        // paused，所有分片就被静默丢弃、一个 ack 都不发，发送方只能等到 ack 超时。
        // 终态（完成/失败/取消）由 store 自己拒绝，不会写坏数据。
        if (task.status !in setOf("downloading", "paused", "queued")) return
        val result = artifactDownloadStore.append(frame.runtimeId, frame.transferId, frame.offset, frame.data)
        if (!result.recognized || result.runtimeId == null) return
        updateState { reducer.reduceArtifactChunk(it, result.runtimeId, frame.transferId,
            frame.offset, frame.data.size, result.receivedOffset) }
        if (!pullDownloads.onChunk(frame.transferId, frame.offset, frame.data.size, result.receivedOffset)) {
            Log.i(RELOAD_TRACE_TAG, "in chunk.dropped transferId=${frame.transferId} reason=no_scheduler")
        }
    }

    /**
     * 把「哪些下载该由 PullScheduler 驱动」与当前状态对齐：新建缺失的、去掉已结束的。
     *
     * 下载只有一种模式（ADR-0005 的范围下载），所以每个活跃任务都归调度器管。
     */
    private fun syncPullSchedulers() {
        val state = mutableState.value
        // 交互流量优先：会话同步在途、或用户消息/turn 在跑时，把下载在途压到 1 个 chunk，
        // 别让分片堆在控制帧前面。下载自己的命令要排除：它的完成信号是 `artifact.*` 而不是
        // `command.result`，拿它当交互判据会把整个下载永久压成 1 MiB。
        val downloadCommandIds = state.downloads.values.mapNotNullTo(mutableSetOf(), ArtifactDownload::commandId)
        val interactive = state.sessionSyncCommands.isNotEmpty() ||
            state.sessionSyncRequests.isNotEmpty() ||
            state.pendingCommands.keys.any { it !in downloadCommandIds } ||
            state.runtimes.values.any { it.status == "running" } ||
            (state.pathRttMs != null && state.pathRttMs >= 200L) ||
            state.sharedWorkspaceLoading ||
            state.sharedWorkspacePreviewLoading ||
            state.sharedWorkspaceMutating ||
            state.sharedWorkspacePreviewFile?.tooLarge == true
        // E2E 没就绪（断线/重握手）时不发 read：否则断线期间的请求全变成对面收不到的噪音。
        val connected = state.e2eReady && state.connection == RelayConnection.ONLINE
        pullDownloads.sync(state.downloads.values, interactive, connected)
    }


    /**
     * 开始一次上传：算完 sha256、建任务、让 Host 受理。
     *
     * 哈希必须在发起前算完——Host 要拿它当最终校验值，而 `file.upload.init` 就得把哈希报过去。
     */
    /**
     * 把选择器里的一份文件排进上传队列。
     *
     * [onQueued] 在任务登记完成后（主线程）回调 taskId：composer 要立刻把这个任务挂到
     * 附件 chip 上，否则用户看不到「正在上传」这件事。
     */
    fun queueUpload(uri: Uri, runtimeId: String, onQueued: (String) -> Unit = {}) {
        if (isKimiCode(mutableState.value.runtimes[runtimeId]?.agentKind, runtimeId)) return
        val runtime = mutableState.value.runtimes[runtimeId]
        if (runtime?.agentKind == "openclaw") return
        if (runtime == null) {
            updateState { it.composerFailure(runtimeId, L10n.tr("会话已离线，无法发送文件")) }
            return
        }
        scope.launch {
            val inspected = withContext(Dispatchers.IO) {
                runCatching { ArtifactUploadStore.inspect(application.contentResolver, uri) }
            }.getOrElse { error ->
                updateState { it.composerFailure(runtimeId, L10n.tr("无法读取所选文件：{0}", error.message ?: L10n.tr("未知错误"))) }
                return@launch
            }
            if (inspected.size > MAX_UPLOAD_BYTES) {
                updateState { it.composerFailure(runtimeId, L10n.tr("文件超过 {0} MB 上限", MAX_UPLOAD_BYTES / (1024 * 1024))) }
                return@launch
            }
            if (inspected.size == 0L) {
                updateState { it.composerFailure(runtimeId, L10n.tr("所选文件是空的")) }
                return@launch
            }
            val task = UploadTask(
                taskId = UUID.randomUUID().toString(),
                runtimeId = runtimeId,
                hostId = hostId,
                sourceUri = uri.toString(),
                displayName = inspected.displayName,
                size = inspected.size,
                sha256 = inspected.sha256,
                // 落盘目录带 sha256 段：发送端不知道电脑上已有什么文件，同名文件若都落进
                // 同一个目录，先到的会被后到的覆盖/续传逻辑纠缠，路径引用就歧义了。
                // 内容相同 = sha256 相同 = 同一目录，恰好与续传语义一致。
                directory = uploadDirectoryFor(runtime.cwd, inspected.sha256),
                mimeType = inspected.mimeType,
            )
            artifactUploadStore.register(task)
            updateState { it.copy(uploads = it.uploads + (task.taskId to task)).composerFailure(runtimeId, "") }
            onQueued(task.taskId)
            relay.initUpload(
                requestId = task.taskId,
                runtimeId = runtimeId,
                directory = task.directory,
                fileName = task.displayName,
                size = task.size,
                sha256 = task.sha256,
                mimeType = task.mimeType,
            )
        }
    }

    /** 用户删除一条上传记录（不影响已完成的电脑端文件）。 */
    fun removeUploads(taskIds: Set<String>) {
        if (taskIds.isEmpty()) return
        val cancelled = artifactUploadStore.delete(taskIds)
        synchronized(uploadLock) {
            mutableState.value.uploads.values.filter { it.taskId in taskIds }.forEach { task ->
                task.uploadId?.let(uploadLastReadAt::remove)
                uploadLastAdvertiseAt.remove(task.taskId)
            }
        }
        updateState { it.copy(uploads = it.uploads - taskIds) }
        cancelled.forEach(relay::cancelUpload)
    }

    private fun tickPullSchedulers() = syncPullSchedulers()

    /** 设备侧判定完成：同步存储层的成功/失败状态，只有校验发布成功才告诉 Host 收摊。 */
    private fun completePull(transferId: String) {
        val state = mutableState.value
        val task = state.downloads.values.firstOrNull {
            it.transferId == transferId && it.status in setOf("queued", "downloading", "paused")
        } ?: return
        val artifactId = task.artifact?.artifactId ?: return
        val runtimeId = task.transferRuntimeId ?: state.hostId ?: return
        val result = runCatching { artifactDownloadStore.finish(runtimeId, transferId, artifactId) }
        val persisted = artifactDownloadStore.load().firstOrNull { it.taskId == task.taskId }
        updateState { current ->
            val latest = current.downloads[task.taskId] ?: return@updateState current
            if (latest.transferId != transferId || latest.status !in setOf("queued", "downloading", "paused")) {
                return@updateState current
            }
            current.copy(
                downloads = if (persisted == null) current.downloads else current.downloads + (task.taskId to persisted),
                feedback = current.feedback,
            )
        }
        if (result.getOrNull() != null) relay.doneArtifact(transferId)
        scope.launch(Dispatchers.IO) {
            val removed = artifactDownloadStore.trimCache(protectedTaskId = task.taskId.takeIf { result.getOrNull() != null })
            if (removed.isNotEmpty()) updateState { it.copy(downloads = it.downloads - removed) }
        }
    }

    private fun sessionHistoryKey(runtimeId: String): String = runtimeId

    private fun offlineHistoryKey(sessionId: String): String = "offline:$sessionId"

    /** 普通连接的 E2E 选项：用已配对 Host 的 pskRoot 发起握手。没有就降级（连接后收不到问候）。 */
    private fun defaultE2eOptions(credential: DeviceCredential): E2eConnectOptions? {
        val pskRoot = runCatching {
            Crypto.fromBase64UrlFixed(pairing.pskRoot, Crypto.SYMMETRIC_KEY_BYTES, "pskRoot")
        }.getOrNull() ?: return null
        return E2eConnectOptions(
            hostId = pairing.hostId,
            deviceId = credential.deviceId,
            deviceKeyPair = deviceKeyPair(),
            pskRoot = pskRoot,
            lanEndpoints = pairing.lanEndpoints,
        )
    }

    private fun localizedError(error: Throwable, fallback: String): String {
        val message = error.message
        return if (message?.any { it in '\u4e00'..'\u9fff' } == true) message else fallback
    }

    private fun scheduleReconnect(immediate: Boolean = false) {
        if (pairingAwaitingAccept) return
        if (reconnectJob?.isActive == true) {
            if (!immediate) return
            reconnectJob?.cancel()
            reconnectJob = null
        }
        val credential = device ?: return
        reconnectJob = scope.launch {
            if (immediate) {
                reconnectDelayMs = 500L
            } else {
                delay(reconnectDelayMs)
                reconnectDelayMs = (reconnectDelayMs * 2).coerceAtMost(30_000)
            }
            connect(credential)
        }
    }

    private fun autoResumeDownloads() {
        if (mutableState.value.connection != RelayConnection.ONLINE) return
        val hostId = mutableState.value.hostId ?: return
        val resumable = mutableState.value.downloads.values.filter { task ->
            task.status in setOf("paused", "queued", "downloading") &&
                task.commandId == null &&
                (task.sourcePath != null || task.sourceArtifactId != null)
        }
        for (task in resumable) {
            Log.i(RELOAD_TRACE_TAG, "download.auto_resume taskId=${task.taskId} received=${task.receivedBytes}")
            retryDownload(task.taskId)
        }
    }
}
